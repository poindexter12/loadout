'use strict';

const { classifyVerificationKind, commandVerificationResult, verificationAccepted, verificationFailureDiagnostic, verificationOutcome, verificationRequirement, validateVerificationWaiver, verificationWaiverDiagnostic, verifyCaptureWrapperCommand } = require('../kernel/verification.js');
const { runProcessVerification } = require('../ports/process.js');
const { verificationTimeoutGuidance } = require('../refusal-guidance.js');
// SQ-275: landedness has exactly one authority, the remote's live advertisement.
const { landedRemoteFromTarget, landedRemoteUnavailableMessage, proveLandedOnRemote } = require('./landed-authority.js');
const { decideSubmissionAdmission } = require('../kernel/submission');
const { isSourceRevisionAdapterFacts, sourceRevisionBaseline } = require('../source-revision-capability.js');
const { reviewCandidateFromSubmission, reviewRelationFor, reviewRelationRef, reviewRelationOutcome, reviewLockMessage, reviewProvenance } = require('../kernel/review-binding');
const { assembleWave, openWave, recordAssembledWaveGate, recordWaveDelivery } = require('../kernel/wave');
const { AWAITING_MERGE_OUTCOME, isSafeBranchName, isSafeRefComponent, validateWavePullRequest, waveBranchName } = require('../kernel/pr-delivery.js');
const { createGhPrPort, PrDeliveryUnavailableError } = require('../ports/github-pr.js');
const { isInScope, scopedPaths } = require('../scope-match');
const { parseWorktreeList, provisionWorktreeSync } = require('../worktrees.js');
const backupRefs = require('../backup-refs');
const os = require('node:os');
import type { VerificationResult } from '../kernel/verification.js';
import type { GitHubPrPort } from '../ports/github-pr.js';

const PR_CONVENTIONAL_TYPES = ['feat', 'fix', 'perf', 'refactor', 'revert', 'docs', 'test', 'build', 'ci', 'style', 'chore'];
const PR_CONVENTIONAL_TITLE_RE = /^(feat|fix|perf|refactor|revert|docs|test|build|ci|style|chore)(?:\([^)]*\))?!?:\s*/i;
const PR_BOARD_REF_RE = /\b(?:SQ|US)-\d+\b/g;
// An absolute local path anywhere in the text, however it is glued to what
// precedes it: `preserve=/Users/alice/private` leaked while this pattern only
// matched at the start of the text or after whitespace, a quote or a paren
// (SQ-398). The lookbehind refuses only the characters that would make the
// slash part of a longer token — a word character, `.`, `~`, or another slash
// — which is what keeps a URL (`https://host/a/b`), a repo-relative path
// (`plugins/sidequest/x.ts`), a dotted relative path (`./scripts/build.mjs`)
// and a fraction or date (`1/2`, `2026/11/13`) out of the match. `:` and `=`
// are deliberately allowed: a URL survives because a scheme's `//` has no path
// segment before its next slash, and that second slash is itself preceded by a
// slash.
const PR_LOCAL_PATH_RE = /(?<![\w.~/\\])(?:~|[A-Za-z]:)?[\\/](?:[^\s\\/]+[\\/])+[^\s]*/g;
const PR_SUMMARY_MAX = 100;
const PR_BODY_TITLE_MAX = 200;

// GitHub text stands alone: no board refs, no local paths, no control characters.
function githubText(value: any, repo: string) {
  let text = String(value || '').replace(/[\u0000-\u001f\u007f]+/g, ' ');
  if (repo) text = text.split(repo).join('[path]');
  return text
    .replace(/\[path\][\\/][^\s]*/g, '[path]')
    .replace(PR_BOARD_REF_RE, '')
    .replace(PR_LOCAL_PATH_RE, '[path]')
    .replace(/\(\s*[,;:]*\s*\)|\[\s*[,;:]*\s*\]/g, '')
    .replace(/\s+([,;:.)\]])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s,;:.\-–—]+|[\s,;:\-–—]+$/g, '')
    .trim();
}

function clipText(value: string, max: number) {
  return value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`;
}

function wavePullRequestText(repo: string, tickets: any[]) {
  const titles = tickets.map((ticket: any) => githubText(ticket.title, repo) || 'Untitled change');
  const types = new Set(titles.map((title: string) => PR_CONVENTIONAL_TITLE_RE.exec(title)?.[1]?.toLowerCase()).filter(Boolean));
  const type = PR_CONVENTIONAL_TYPES.find((candidate) => types.has(candidate)) || 'chore';
  const summaries = titles.map((title: string) => title.replace(PR_CONVENTIONAL_TITLE_RE, '').trim() || 'Untitled change');
  const more = summaries.length > 1 ? ` (+${summaries.length - 1} more)` : '';
  const title = `${type}: ${clipText(summaries[0]!, PR_SUMMARY_MAX - more.length)}${more}`;
  const body = [
    `Wave delivery of ${titles.length} change${titles.length === 1 ? '' : 's'}:`,
    '',
    ...titles.map((entry: string) => `- ${clipText(entry, PR_BODY_TITLE_MAX)}`),
    '',
    'Auto-merge is enabled; the required checks gate the merge.',
    '',
  ].join('\n');
  return { title, body };
}

const GIT_SUBCOMMAND_GROUPS = new Set(['worktree', 'remote', 'stash', 'submodule', 'notes']);

// The git arguments behind a failed call: the ones runRecordedGit stamped, or
// the spawned argv with its leading `-c key=value` config pairs dropped.
function failedGitArgs(error: any): string[] {
  if (Array.isArray(error?.sidequestGit?.args)) return error.sidequestGit.args.map(String);
  const argv = Array.isArray(error?.spawnargs) ? error.spawnargs.slice(1).map(String) : [];
  while (argv[0] === '-c' && argv.length > 1) argv.splice(0, 2);
  return argv;
}

function gitCommandLabel(args: string[]) {
  if (!args.length) return 'git';
  const [first, second] = args;
  return GIT_SUBCOMMAND_GROUPS.has(first!) && second && !second.startsWith('-') ? `git ${first} ${second}` : `git ${first}`;
}

// Git progress meters ("Updating files:  45% (430/955)") redraw with carriage
// returns. Keep only what a terminal would finally show on each line, then drop
// the meters themselves, so a refusal never carries a wall of percentages.
const GIT_PROGRESS_LINE_RE = /^[A-Za-z][A-Za-z ]*:\s+\d{1,3}% \(\d+\/\d+\)/;

function stripGitProgress(text: any) {
  return String(text || '')
    .split('\n')
    .map((line: string) => {
      const frames = line.split('\r').filter((frame: string) => frame.trim());
      return (frames[frames.length - 1] || '').trim();
    })
    .filter((line: string) => line && !GIT_PROGRESS_LINE_RE.test(line))
    .join('\n')
    .trim();
}

// SQ-435: a git child killed by its timeout (or any signal) used to surface as
// whatever stderr it had written, which for a checkout is only progress text.
// Name the step, the budget and the signal first; keep any real output after.
function integrationGitError(error: any) {
  const output = stripGitProgress(error?.stderr) || stripGitProgress(error?.stdout);
  const killedBy = typeof error?.signal === 'string' && error.signal ? error.signal : '';
  const timedOut = error?.code === 'ETIMEDOUT';
  if (timedOut || killedBy) {
    const label = gitCommandLabel(failedGitArgs(error));
    const budget = Number(error?.sidequestGit?.timeoutMs);
    const after = budget > 0 ? ` after ${Math.round(budget / 1000)}s` : '';
    const cause = timedOut ? `${label} timed out${after} (killed by ${killedBy || 'SIGTERM'})` : `${label} was killed by ${killedBy}`;
    return output ? `${cause}. Last git output: ${output}` : `${cause}.`;
  }
  return output || stripGitProgress(error?.message || error);
}

// The verification helpers below read only the ticket record, so they live outside
// createSubmissions: waivedSubmissionCandidate needs them without a store instance.

// A submission that has not been consumed by a done transition yet — the
// ticket is parked for the publish transaction, not for another executor.
function pendingSubmission(t?: any) {
  return !!(t && t.submission && (t.submission.commit || t.submission.sourceRevision) && !t.submission.integratedAt);
}

// Which verify the next verification runs. A live dispatch's pin always wins
// (update keeps it in step with the ticket verify). Once that dispatch is
// terminal, an orchestrator re-pin of the pending submission
// (update({ref, verify}), recorded in ticket.verificationAmendments) wins over
// the requirement pinned at dispatch. A fresh submission drops the re-pin.
function pinnedVerificationRequirement(ticket: any) {
  const liveDispatch = ticket.dispatch && typeof ticket.dispatch === 'object' && !ticket.dispatch.terminalAt;
  const repinned = !liveDispatch && pendingSubmission(ticket) ? ticket.submission?.verificationRequirement : null;
  if (repinned && typeof repinned === 'object') return repinned;
  const pinned = ticket.dispatch?.verificationRequirement || ticket.dispatch?.lifecycleAttempt?.verificationRequirement || ticket.lifecycleAttempt?.verificationRequirement;
  if (pinned && typeof pinned === 'object') return pinned;
  const legacyCommand = String(ticket.executorVerify || ticket.submission?.verify || '').trim();
  if (!legacyCommand) {
    return verificationRequirement({ kind: 'custom', evidence: 'legacy project verifier was not recorded' });
  }
  return verificationRequirement({
    kind: classifyVerificationKind(legacyCommand, ticket.executorVerifyKind),
    command: legacyCommand,
    evidence: legacyCommand,
    artifact: ticket.executorAttestationArtifact,
  });
}

function recordedVerificationCaptures(ticket: any) {
  return Array.isArray(ticket?.verificationCaptures) ? ticket.verificationCaptures : [];
}

// SQ-179: the ticket thread carries orchestrator capture waivers; the claim holder and the
// submitter are excluded as authors so an executor can never waive its own capture.
function captureWaiverOptions(ticket: any, by?: any) {
  return {
    comments: Array.isArray(ticket?.comments) ? ticket.comments : [],
    excludedAuthors: [ticket?.claim?.by, by].map((author) => String(author || '').trim()).filter(Boolean),
  };
}

// SQ-456: the capture waiver that admits `commit` at submit, or null. It answers one
// question for the board's ticket-ref repin: has an orchestrator waived a capture of
// exactly this candidate, for the pinned command and the live dispatch attempt? So it
// asks the same commandVerificationResult that submit admission asks, with the same
// excluded authors, and adds what a repin needs on top: `by` holds the live claim, no
// submission is parked, and the candidate is the capture's own commit (no release-
// fragment carry). A passed capture is not a waiver, so it never moves the ref either.
function waivedSubmissionCandidate(ticket: any, by: unknown, commit: unknown) {
  const submitter = String(by || '').trim();
  if (!ticket || !submitter || String(ticket.claim?.by || '').trim() !== submitter || pendingSubmission(ticket)) return null;
  const candidate = String(commit || '').trim().toLowerCase();
  if (!/^[0-9a-f]{40,64}$/.test(candidate)) return null;
  const requirement = pinnedVerificationRequirement(ticket);
  if (!requirement?.command || requirement.kind === 'attestation' || requirement.kind === 'manual') return null;
  const verification = commandVerificationResult(requirement, requirement.command, recordedVerificationCaptures(ticket), ticket.ref, { source: 'git', value: candidate }, String(ticket.dispatchNonce || ''), captureWaiverOptions(ticket, submitter));
  const result = verification?.result;
  return result?.status === 'skipped' && result.waiver ? result.waiver : null;
}

// SQ-520: the passed capture that admits exactly `commit` at submit, or null. The ticket ref
// lags the verified candidate in two ordinary ways: a continuation's briefing sync rebases the
// retained checkpoint the ref names (SQ-519), and an executor commits past the pinned commit
// (SQ-500, muximus SQ-184). Neither has a board commit left to repin through, so submit repins
// the ref when the candidate carries a passed capture of the pinned command for the live
// dispatch attempt and also succeeds the pinned commit in Git (commitScope decides that half).
// The same holder rules as a waiver apply, and only an exact capture of this candidate counts:
// a release-fragment carry never moves the ref.
function verifiedSubmissionCandidate(ticket: any, by: unknown, commit: unknown) {
  const submitter = String(by || '').trim();
  if (!ticket || !submitter || String(ticket.claim?.by || '').trim() !== submitter || pendingSubmission(ticket)) return null;
  const candidate = String(commit || '').trim().toLowerCase();
  if (!/^[0-9a-f]{40,64}$/.test(candidate)) return null;
  const requirement = pinnedVerificationRequirement(ticket);
  if (!requirement?.command || requirement.kind === 'attestation' || requirement.kind === 'manual') return null;
  const verification = commandVerificationResult(requirement, requirement.command, recordedVerificationCaptures(ticket), ticket.ref, { source: 'git', value: candidate }, String(ticket.dispatchNonce || ''));
  const result = verification?.result;
  if (result?.status !== 'passed') return null;
  const capture = recordedVerificationCaptures(ticket).find((entry: any) => entry?.status === 'passed'
    && entry?.ticket === ticket.ref
    && entry?.command === requirement.command
    && String(entry?.dispatchNonce || '') === String(ticket.dispatchNonce || '')
    && entry?.candidate?.source === 'git'
    && String(entry?.candidate?.value || '').toLowerCase() === candidate);
  return { capture: capture?.id ? String(capture.id) : null, logPath: result.logPath || null };
}

function createSubmissions(dependencies: any) {
  const { EXECUTOR_VERIFY_MAX, INTEGRATION_VERIFY_OUTPUT_TAIL_BYTES, MANUAL_VERIFY_PREFIX, acquireLock, addComment, appendReworkEvent, artifactWorkingState, autoReleasedClaimMessage, attestationErrors, boardConfig, boundedExcerptForSubmission, commitScope, completionTreeCheck, coerceStatus, createComment, crypto, dirtyPathKey, dispatchState, executionScope, ensureDir, execFileSync, fs, getTicket, integrationTarget, integrationTargetCommit, listTickets, manualVerify, normalizeDeliveryMode, normalizeIntegrationBranch, normalizeIntegrationVerifyTimeoutMs, nullableText, path, prepareComment, projectDir, putTicket, queueEventNotification, readMeta, recordedReviewPass, recordLifecycleAttempt, releaseLock, resolveDeliveryConfig, setDispatchTerminal, spawnSync, stampDispatchEvent, ticketLockPath, transaction, unregisterClaim, verifyCommandErrors, verifyCommandError, withTicketLock, transitionAttempt, attemptDiagnostic } = dependencies;
  const boundedExcerpt = boundedExcerptForSubmission;

const SUBMISSION_COMMIT_RE = /^[0-9a-f]{7,64}$/i;
const SUBMISSION_GITREF_MAX = 200;
const SUBMISSION_WORKTREE_MAX = 500;
const DEFAULT_CHECKPOINT_TTL_MIN = 60;
const MAX_CHECKPOINT_TTL_MIN = 24 * 60;
const CHECKPOINT_VERIFY_MAX = 4000;
const CHECKPOINT_VERIFY_EXCERPT_MAX = 500;
const VERIFICATION_CAPTURE_MAX = 32;
const REJECTION_REVIEW_MAX = 1000;
const REJECTION_REASON_MAX = 4000;
const WORKING_TREE_DELIVERY_METHODS = new Set(['reset', 'working-tree', 'manual']);
const INTEGRATION_TARGET_DIRTY_PATH_LIMIT = 8;

type WaveGate = {
  state?: string;
};

type WaveState = {
  id: string;
  participants: string[];
  gate?: WaveGate;
};

type WaveSubmission = {
  wave?: WaveState;
  changedPaths?: string[];
  gitRef?: string;
  commit?: string;
  commits?: string[];
  noOp?: boolean;
};

type WaveTicket = {
  id: string;
  ref: string;
  submission: WaveSubmission;
};

type WaveDeliveryOptions = {
  target?: {
    branch?: string;
    upstream?: string;
  };
  mode?: string;
  deliveryRevision?: {
    source?: string;
    value?: string;
    observedAt?: string;
  };
  deliveryVerification?: VerificationResult;
  prPort?: GitHubPrPort;
  onVerifyPhase?: (event: { phase: string; state: string; command?: string | null; status?: string | null; durationMs?: number | null }) => void;
};

type ExactWaveAdmission =
  | { ok: true; tickets: WaveTicket[]; wave: WaveState; participantRefs: string[] }
  | { ok: false; reason: string; message?: string; tickets?: WaveTicket[] };

function sourceRevisionMetadata(revision?: any) {
  if (!revision || typeof revision !== 'object') return null;
  const source = String(revision.source || '').trim();
  const value = String(revision.value || '').trim();
  const observedAt = String(revision.observedAt || '').trim();
  if (!source || !value || !Number.isFinite(Date.parse(observedAt))) {
    throw new Error('invalid source revision metadata');
  }
  return Object.freeze({ source, value, observedAt: new Date(observedAt).toISOString() });
}

function changedSurfacesMetadata(surfaces?: any) {
  if (!Array.isArray(surfaces)) return [];
  return Array.from(new Set(surfaces.map((surface?: any) => String(surface).trim().replace(/\\/g, '/')).filter(Boolean)));
}

function projectCapabilityMetadata(capabilities?: any) {
  if (!capabilities || typeof capabilities !== 'object') return {};
  const metadata: Record<string, boolean> = {};
  for (const name of ['process', 'worktree', 'review']) {
    if (typeof capabilities[name] === 'boolean') metadata[name] = capabilities[name];
  }
  return metadata;
}

function projectUsesGit(slug: any) {
  const projectPath = String(readMeta(slug)?.path || '').trim();
  if (!projectPath) return true;
  let directory = path.resolve(projectPath);
  for (;;) {
    if (fs.existsSync(path.join(directory, '.git'))) return true;
    const parent = path.dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}

function isArtifactSubmission(submission?: any) {
  return Boolean(submission?.sourceRevision && !submission?.commit);
}

function rejectionHistory(ticket?: any) {
  return Array.isArray(ticket?.rejectedSubmissions)
    ? ticket.rejectedSubmissions.filter((entry: any) => entry)
    : [];
}

function sameSourceRevision(left?: any, right?: any) {
  return Boolean(
    left?.source
    && right?.source
    && left.source === right.source
    && left.value === right.value
  );
}

function replacesGitRetryCandidate(retryCheckpoint: any, checkpoint: any) {
  return retryCheckpoint?.candidate?.source === 'git'
    && checkpoint?.candidate?.source === 'git'
    && retryCheckpoint.candidate.value !== checkpoint.candidate.value;
}

function submissionRetryCheckpoint(ticket: any, checkpoint: any) {
  if (!ticket.submissionRetry || replacesGitRetryCandidate(ticket.submissionRetry, checkpoint)) {
    ticket.submissionRetry = checkpoint;
  }
  return ticket.submissionRetry;
}

function hasExplicitSubmissionCandidate(opts: any) {
  return Boolean(String(opts?.commit || '').trim());
}

function hydratedSubmissionOptions(opts: any, retryCheckpoint: any) {
  if (!retryCheckpoint || hasExplicitSubmissionCandidate(opts)) return opts;
  const candidate = retryCheckpoint.candidate;
  const sourceRevision = candidate?.source === 'git' ? null : candidate;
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
    admissionFacts: sourceRevision
      ? opts.admissionFacts
      : opts.admissionFacts || retryCheckpoint.admissionFacts,
  };
}

function rejectedSubmissionMatches(submission?: any, rejected?: any) {
  if (submission?.sourceRevision || rejected?.sourceRevision) {
    return sameSourceRevision(submission?.sourceRevision, rejected?.sourceRevision);
  }
  return Boolean(
    submission?.commit
    && rejected?.commit
    && String(submission.commit).toLowerCase() === String(rejected.commit).toLowerCase()
  );
}

function putTicketTransaction(slug: any, ticket: any) {
  return transaction(() => putTicket(slug, ticket));
}

function candidateReviewRelation(slug: any, ticket: any, tickets: any[] = listTickets(slug)) {
  return reviewRelationFor(ticket, tickets, (idOrRef: string) => getTicket(slug, idOrRef));
}

function pendingCandidateBlocksWave(slug: any, ticket: any, tickets: any[]) {
  return pendingSubmission(ticket) && reviewRelationOutcome(candidateReviewRelation(slug, ticket, tickets)) !== 'rejected';
}

// Every mutation that would move, replace, or erase a candidate under review
// stops here. Presence of either half of the binding is enough, so a legacy
// one-sided relation refuses exactly like a complete one.
function candidateReviewLocked(slug: any, ticket: any, operation: string) {
  const relation = candidateReviewRelation(slug, ticket);
  if (!relation) return null;
  return {
    ok: false,
    reason: 'candidate_review_locked',
    ticket,
    relation,
    message: reviewLockMessage(operation, ticket, relation),
  };
}

// Both identities come from the immutable terminal attempt snapshots rather than
// the live dispatch record, which a later prepared attempt rewrites in place.
function terminalReviewFailure(ticket: any, relation: any) {
  const reviewTicket = relation.reviewTicket;
  if (relation.conflict || !reviewTicket || reviewTicket.status !== 'done') {
    return `${reviewRelationRef(relation)} has not terminally completed its bound review of ${ticket.ref}`;
  }
  const target = reviewTicket.reviewTarget;
  const submitted = reviewCandidateFromSubmission(ticket.submission);
  if (target?.ticketId !== ticket.id || target?.candidate?.source !== submitted?.source || target?.candidate?.value !== submitted?.value) {
    return `${reviewRelationRef(relation)} is not the review of this exact candidate`;
  }
  const provenance = reviewProvenance(ticket, reviewTicket);
  if (provenance.reason === 'source_attempt_missing') {
    return `${ticket.ref} has no terminal dispatch attempt that submitted candidate ${submitted?.value || 'under review'}`;
  }
  if (provenance.reason === 'review_attempt_missing') {
    return `${reviewRelationRef(relation)} has no terminal done dispatch attempt for its bound review of ${ticket.ref}`;
  }
  if (provenance.reason === 'agent_identity_missing') {
    return `${reviewRelationRef(relation)} and ${ticket.ref} do not both carry a hook-bound runtime agent identity`;
  }
  if (provenance.reason === 'shared_agent_identity') {
    return `${reviewRelationRef(relation)} was completed by the same runtime identity that submitted ${ticket.ref}`;
  }
  return null;
}

function rejectionQuarantineRef(ticket: any, rejectionNumber: number) {
  return `refs/sidequest/${ticket.ref}-rejected${rejectionNumber === 1 ? '' : `-${rejectionNumber}`}`;
}

function finalizePendingRejection(ticket: any, rejected: any) {
  const source = rejected.source || 'mcp';
  rejected.preservationState = 'preserved';
  delete rejected.preservationError;
  if (rejected.rejectionKind === 'rework') {
    const previousStatus = rejected.previousStatus || ticket.status;
    if (ticket.submission && rejectedSubmissionMatches(ticket.submission, rejected)) {
      ticket.submission = null;
      ticket.status = 'todo';
      ticket.statusTransition = { from: previousStatus, to: ticket.status, at: rejected.rejectedAt };
    }
    appendReworkEvent(ticket, 'submission_rejected', {
      at: rejected.rejectedAt,
      by: rejected.rejectedBy,
      source,
      fromStatus: previousStatus,
      toStatus: ticket.status,
    });
  } else {
    appendReworkEvent(ticket, 'submission_validation_rejected', {
      at: rejected.rejectedAt,
      by: rejected.rejectedBy,
      source,
    });
  }
  ticket.lastEventType = 'status';
  ticket.lastEventSource = source;
  ticket.updatedAt = rejected.rejectedAt;
}

function preservePendingRejection(slug: any, ticket: any, rejected: any, root: string) {
  const history = rejectionHistory(ticket);
  const firstRejectionNumber = Math.max(1, history.indexOf(rejected) + 1);
  let preserved: any = { ok: false, reason: 'quarantine_ref_exhausted' };
  for (let attempt = 0; attempt < 100; attempt += 1) {
    rejected.quarantineRef = rejectionQuarantineRef(ticket, firstRejectionNumber + attempt);
    putTicketTransaction(slug, ticket);
    preserved = commitScope.preserveCommitRef(root, rejected.commit, rejected.quarantineRef, { noOverwrite: true });
    if (preserved.ok || preserved.reason !== 'git_ref_collision') break;
  }
  if (!preserved.ok) {
    rejected.preservationError = {
      reason: preserved.reason,
      ...(preserved.message ? { message: preserved.message } : {}),
    };
    putTicketTransaction(slug, ticket);
    return {
      ok: false,
      reason: 'rejected_submission_preservation_failed',
      ticket,
      message: `Could not preserve ${rejected.commit} at ${rejected.quarantineRef}: ${preserved.reason}${preserved.message ? `: ${preserved.message}` : ''}`,
    };
  }
  rejected.commit = preserved.commit;
  finalizePendingRejection(ticket, rejected);
  putTicketTransaction(slug, ticket);
  return { ok: true, ticket, rejected };
}

function preserveRejectedSubmission(slug: any, ticket: any, rejected: any, root: string) {
  if (!rejected.sourceRevision) {
    if (!root) {
      return {
        ok: false,
        reason: 'rejected_submission_preservation_failed',
        ticket,
        message: `rework: refused ${ticket.ref}; missing project path`,
      };
    }
    return preservePendingRejection(slug, ticket, rejected, root);
  }
  rejected.preservationState = 'preserved';
  delete rejected.preservationError;
  delete rejected.quarantineRef;
  finalizePendingRejection(ticket, rejected);
  putTicketTransaction(slug, ticket);
  return { ok: true, ticket, rejected };
}

function reconcileSubmissionRejections(slug?: any, idOrRef?: any) {
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  return withTicketLock(slug, found.id, () => {
    const ticket = getTicket(slug, found.id);
    if (!ticket) return { ok: false, reason: 'not_found' };
    const pending = rejectionHistory(ticket).filter((entry: any) => entry.preservationState === 'pending');
    if (!pending.length) return { ok: true, ticket, recovered: [] };
    // Finishing a half-written rejection of the candidate currently under review
    // would reject it by the back door, so only a record of some OTHER candidate
    // may still be completed.
    if (pending.some((entry: any) => rejectedSubmissionMatches(ticket.submission, entry))) {
      const reviewLock = candidateReviewLocked(slug, ticket, 'reconcile rejected submission');
      if (reviewLock) return reviewLock;
    }
    const root = String(readMeta(slug)?.path || '').trim();
    const recovered: any[] = [];
    for (const rejected of pending) {
      const result = preserveRejectedSubmission(slug, ticket, rejected, root);
      if (!result.ok) return Object.assign(result, { recovered });
      recovered.push(result.rejected);
    }
    queueEventNotification(slug, ticket, ticket.lastEventType, ticket.lastEventSource);
    return { ok: true, ticket, recovered };
  });
}

function checkpointTtlMs(ttlMinutes?: any) {
  const minutes = ttlMinutes == null ? DEFAULT_CHECKPOINT_TTL_MIN : Number(ttlMinutes);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_CHECKPOINT_TTL_MIN) {
    throw new Error(`checkpoint TTL must be an integer from 1 to ${MAX_CHECKPOINT_TTL_MIN} minutes`);
  }
  return minutes * 60 * 1000;
}

function checkpointProjection(ticket?: any, now?: any) {
  const checkpoint = ticket && ticket.checkpoint;
  if (!checkpoint) return null;
  const atMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const expiresMs = Date.parse(checkpoint.expiresAt);
  let state = 'expired';
  if (Number.isFinite(expiresMs) && expiresMs > atMs) {
    if (pendingSubmission(ticket)) state = 'submitted';
    else if (ticket.status === 'done') state = 'completed';
    else {
      const claim = ticket.claim;
      // A checkpoint is recoverable when nobody holds the ticket, never because
      // the holder has been at it a while.
      if (!claim || !claim.by) state = 'recoverable';
      else state = claim.by === checkpoint.by ? 'active' : 'resumed';
    }
  }
  const verify = boundedExcerpt(String(checkpoint.verify || ''), CHECKPOINT_VERIFY_EXCERPT_MAX);
  return {
    id: checkpoint.id,
    state,
    by: checkpoint.by,
    at: checkpoint.at,
    expiresAt: checkpoint.expiresAt,
    ttlMinutes: checkpoint.ttlMinutes,
    kind: checkpoint.kind || 'review',
    commit: checkpoint.commit || null,
    gitRef: checkpoint.gitRef || null,
    failure: checkpoint.failure || null,
    worktree: checkpoint.worktree || null,
    verify: verify.text,
    verifyLength: verify.length,
    verifyTruncated: verify.truncated,
    ...(checkpoint.backupRef ? { backupRef: checkpoint.backupRef } : {}),
    ...(checkpoint.backupError ? { backupError: checkpoint.backupError } : {}),
  };
}

function oracleProjection(ticket?: any) {
  const oracle = ticket && ticket.oracle;
  if (ticket?.status !== 'awaiting-oracle' || !oracle) return null;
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
    `ask: ${ask.replace(/\s+/g, ' ')}`,
  ].filter(Boolean).join(', ');
  return { round, at, candidate, deliverable, ask, summary };
}

function checkpointCommentBody(checkpoint?: any) {
  const candidate = [
    checkpoint.commit ? `commit ${checkpoint.commit}` : null,
    checkpoint.worktree ? `worktree ${checkpoint.worktree}` : null,
  ].filter(Boolean).join(', ');
  const backup = checkpoint.backupRef
    ? `\nBackup: ${checkpoint.backupRef}`
    : checkpoint.backupError ? `\nBackup: not written (${checkpoint.backupError})` : '';
  return `Live review checkpoint ${checkpoint.id}\nCandidate: ${candidate}\nVerification: ${checkpoint.verify}${backup}\nExpires: ${checkpoint.expiresAt}`;
}

function checkpointTicket(slug?: any, idOrRef?: any, by?: any, opts?: any) {
  opts = opts || {};
  by = String(by || 'agent');
  const commit = opts.commit == null || String(opts.commit).trim() === '' ? null : String(opts.commit).trim().toLowerCase();
  if (commit && !SUBMISSION_COMMIT_RE.test(commit)) {
    throw new Error(`invalid commit "${opts.commit}": pass the verified commit's hex hash (7-64 chars)`);
  }
  const worktree = opts.worktree == null || String(opts.worktree).trim() === '' ? null : String(opts.worktree).trim();
  if (worktree && (!path.isAbsolute(worktree) || worktree.length > SUBMISSION_WORKTREE_MAX)) {
    throw new Error(`checkpoint worktree must be an absolute path no longer than ${SUBMISSION_WORKTREE_MAX} characters`);
  }
  if (!commit && !worktree) throw new Error('checkpoint requires a commit hash or absolute worktree path');
  const verify = String(opts.verify || '').trim();
  if (!verify) throw new Error('checkpoint verification evidence is required');
  if (verify.length > CHECKPOINT_VERIFY_MAX) throw new Error(`checkpoint verification evidence exceeds ${CHECKPOINT_VERIFY_MAX} characters`);
  const ttlMs = checkpointTtlMs(opts.ttlMinutes);
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  return withTicketLock(slug, found.id, () => {
    const t = getTicket(slug, found.id);
    if (!t) return { ok: false, reason: 'not_found' };
    if (t.status === 'done') return { ok: false, reason: 'done', ticket: t };
    if (pendingSubmission(t)) return { ok: false, reason: 'submitted', ticket: t, submission: t.submission };
    const held = t.claim;
    if (!held || !held.by) return { ok: false, reason: 'not_claimed', ticket: t };
    if (held.by !== by) return { ok: false, reason: 'not_owner', ticket: t, claim: held };
    const nowMs = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    const now = new Date(nowMs).toISOString();
    const checkpoint = {
      id: `cp_${crypto.randomBytes(8).toString('hex')}`,
      by,
      at: now,
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
      ttlMinutes: ttlMs / 60000,
      kind: opts.kind === 'submission_rejected' ? 'submission_rejected' : 'review',
      commit,
      gitRef: opts.gitRef == null ? null : String(opts.gitRef).trim().slice(0, SUBMISSION_GITREF_MAX),
      failure: opts.failure && typeof opts.failure === 'object' ? {
        reason: String(opts.failure.reason || '').trim(),
        message: String(opts.failure.message || '').trim(),
      } : null,
      worktree,
      verify,
    } as any;
    // A commit-bearing review checkpoint is also the board's backup operation
    // (SQ-178): the commit is pinned at refs/sidequest-backup/<REF>/<stamp>
    // with a reflog, never under the candidate namespace. A rejected
    // submission is already preserved at its quarantine ref, so it skips this.
    if (commit && checkpoint.kind === 'review') {
      const backup = backupRefs.writeBackupRef(worktree || readMeta(slug)?.path, t.ref, commit, {
        now: nowMs,
        reason: `sidequest checkpoint ${t.ref} ${checkpoint.id}`,
      });
      if (backup.ok) {
        checkpoint.backupRef = backup.gitRef;
      } else {
        checkpoint.backupError = `${backup.reason}: ${backup.message}`.slice(0, 500);
      }
    }
    const body = opts.commentBody == null ? checkpointCommentBody(checkpoint) : String(opts.commentBody);
    const prepared = prepareComment({ by, body, source: opts.source || 'cli' });
    if (!prepared.ok) throw new Error(`checkpoint comment ${prepared.reason}`);
    const comment = createComment(prepared, now);
    if (!Array.isArray(t.comments)) t.comments = [];
    t.comments.push(comment);
    t.checkpoint = checkpoint;
    t.claim = Object.assign({}, held, { activeAt: now });
    t.lastEventType = 'comment';
    t.lastEventSource = comment.source;
    t.updatedAt = now;
    putTicket(slug, t);
    queueEventNotification(slug, t, 'comment', comment.source, { commentBody: comment.body });
    return { ok: true, ticket: t, checkpoint: checkpointProjection(t, nowMs), comment };
  });
}

function submissionUnscopedPaths(paths?: any) {
  return Array.from(new Set((Array.isArray(paths) ? paths : [])
    .map((value?: any) => String(value || '').trim().replace(/\\/g, '/'))
    .filter(Boolean)));
}

// A shared tree can contain user dirt at launch and sibling dirt added later.
// Content identity proves the first case; the submitted range proves the second.
// Neither belongs in this ticket's commit, so closeout reports it without pushing
// the executor to sweep foreign work into scope (SQ-95, SQ-1328).
function inheritedDirtyPaths(slug?: any, ticket?: any) {
  const baseline = dispatchState(ticket)?.dirtyBaseline;
  const inherited = new Map<string, string>();
  if (!Array.isArray(baseline) || !baseline.length) return inherited;
  let current: any[];
  try {
    current = artifactWorkingState(slug);
  } catch (_: any) {
    return inherited;
  }
  const identities = new Map(current.map((entry: any) => [dirtyPathKey(entry.path), entry.identity]));
  for (const entry of baseline) {
    if (!entry || typeof entry.path !== 'string' || typeof entry.identity !== 'string') continue;
    const key = dirtyPathKey(entry.path);
    if (identities.get(key) === entry.identity) inherited.set(key, entry.path);
  }
  return inherited;
}

function sharedTreeUnsubmittedWorkingPaths(ticket?: any, range?: any, reportedPaths?: any, inherited?: any) {
  if (dispatchState(ticket)?.sharedTree !== true || !range) return [];
  return reportedPaths.filter((file: string) => !inherited.has(dirtyPathKey(file)));
}

function sharedTreeWorkingPathAdvisory(inheritedPaths?: any, unsubmittedWorkingPaths?: any, excludedScopePaths?: any) {
  const attributedPaths = [
    ...inheritedPaths.map((file: string) => `${file} (present before dispatch)`),
    ...unsubmittedWorkingPaths.map((file: string) => `${file} (not in submitted range)`),
    // Inside the declared scope rather than beside it, so these never reach the unscoped
    // gate — they were dropped from the dirty-scope surface instead (SQ-277).
    ...(Array.isArray(excludedScopePaths) ? excludedScopePaths : [])
      .map((entry: any) => `${entry.path} (${(Array.isArray(entry.owners) ? entry.owners : []).join(', ')})`),
  ];
  if (!attributedPaths.length) return null;
  return `Shared-tree working paths excluded from this submission: ${attributedPaths.join(', ')}. Commit only your declared scope; never stash or revert foreign paths.`;
}

function submissionReadiness(submission?: any) {
  const unscopedPaths = submissionUnscopedPaths(submission?.unscopedPaths);
  if (!unscopedPaths.length) return { ok: true, state: 'ready', reason: null, unscopedPaths };
  return {
    ok: false,
    state: 'partial',
    reason: 'unscoped_paths',
    unscopedPaths,
    message: `PARTIAL: scope-gated paths remain outside this submission: ${unscopedPaths.join(', ')}.`,
  };
}

function submissionProjection(submission?: any) {
  if (!submission) return null;
  return Object.assign({}, submission, { readiness: submissionReadiness(submission) });
}

function submissionRangeMetadata(range?: any, commit?: any) {
  if (!range) return null;
  const base = String(range.base || '').trim().toLowerCase();
  const upstream = String(range.upstream || '').trim();
  const upstreamCommit = String(range.upstreamCommit || '').trim().toLowerCase();
  const commits = Array.isArray(range.commits) ? range.commits.map((value?: any) => String(value).trim().toLowerCase()) : [];
  const changedPaths = Array.isArray(range.changedPaths) ? range.changedPaths.map((value?: any) => String(value).trim().replace(/\\/g, '/')).filter(Boolean) : [];
  const integrationMode = range.integrationMode == null ? null : String(range.integrationMode).trim().toLowerCase();
  const integrationBranch = range.integrationBranch == null ? null : normalizeIntegrationBranch(range.integrationBranch);
  const noOp = range.noOp === true;
  if (!SUBMISSION_COMMIT_RE.test(base) || !upstream || !SUBMISSION_COMMIT_RE.test(upstreamCommit)
    || (!noOp && !commits.length) || (noOp && commits.length) || commits.some((value?: any) => !SUBMISSION_COMMIT_RE.test(value))
    || (!noOp && commits[commits.length - 1] !== commit)
    || (integrationMode != null && !['local', 'remote'].includes(integrationMode))) {
    throw new Error('invalid submission range metadata');
  }
  return Object.assign(
    { base, upstream, upstreamCommit, commits, changedPaths },
    noOp ? { noOp: true } : {},
    integrationMode ? { integrationMode } : {},
    integrationBranch ? { integrationBranch } : {},
  );
}


function submissionGitRef(ticket?: any) {
  return `refs/sidequest/${ticket.ref}`;
}

// SQ-468: the ref integration resolves in the board checkout. A stored worktree-relative gitRef
// (HEAD, say) names the board's own tip there, so the ticket ref stands in for it, the same ref
// validateStoredSubmissionRange checked and pinned during admission.
function storedSubmissionGitRef(ticket?: any) {
  const stored = String(ticket?.submission?.gitRef || '').trim();
  return stored && !commitScope.worktreeRelativeGitRef(stored) ? stored : submissionGitRef(ticket);
}

// SQ-468: a tip_mismatch names both commits it compared, the ref it resolved and the repository it
// resolved it in. Before this it said only "range validation failed: tip_mismatch", which sent
// grooming to retarget the integration branch, a move that cannot change what a ref names.
function tipMismatchFailure(ticket: any, range: any, projectPath?: string) {
  const repo = String(range?.repo || projectPath || 'the board repository');
  const gitRef = String(range?.gitRef || storedSubmissionGitRef(ticket));
  const checked = range?.storedGitRef
    ? `stored gitRef ${range.storedGitRef} names a commit only inside the executor's worktree, so the board checked ${gitRef} in its place, and ${gitRef}`
    : `gitRef ${gitRef}`;
  return `${ticket.ref} integration refused; tip_mismatch: ${checked} resolves to ${range?.refTip || 'another commit'} in ${repo}, not the submitted commit ${range?.tip || ticket?.submission?.commit}. The board resolves that ref in its own checkout, so retargeting the integration branch does not change it.`;
}

const INTEGRATION_GIT_TIMEOUT_MS = 120_000;
// SQ-435: `git worktree add` checks out the whole tree (955 files here), which
// outran the 120s default on a host at load ~35 and was killed mid-checkout.
// Only worktree creation gets the longer budget; every other call keeps 120s.
const INTEGRATION_WORKTREE_ADD_TIMEOUT_MS = 600_000;

// Tests shrink the worktree budget to exercise the timeout path in seconds.
function integrationWorktreeAddTimeoutMs() {
  const override = Number(process.env.SIDEQUEST_TEST_WORKTREE_ADD_TIMEOUT_MS);
  return Number.isInteger(override) && override > 0 ? override : INTEGRATION_WORKTREE_ADD_TIMEOUT_MS;
}

// Runs git and, on failure, stamps the error with the subcommand and budget so
// integrationGitError can say "timed out after Ns" instead of echoing stderr.
function runRecordedGit(repo: string, argv: string[], args: string[], env: any, timeoutMs: number) {
  try {
    return execFileSync('git', argv, {
      cwd: repo,
      encoding: 'utf8',
      env,
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error: any) {
    if (error && typeof error === 'object') error.sidequestGit = { args, timeoutMs };
    throw error;
  }
}

function integrationGit(repo: string, args: string[], options: { timeoutMs?: number } = {}) {
  return runRecordedGit(
    repo,
    ['-c', 'core.editor=true', ...args],
    args,
    { ...process.env, GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' },
    options.timeoutMs || INTEGRATION_GIT_TIMEOUT_MS,
  );
}

// `git worktree add` for an integration scratch tree: quiet (no progress or
// "Preparing worktree" chatter) and on the longer checkout budget.
function addIntegrationWorktree(repo: string, args: string[]) {
  return integrationGit(repo, ['worktree', 'add', '--quiet', ...args], { timeoutMs: integrationWorktreeAddTimeoutMs() });
}

function unmergedIntegrationPaths(repo: string) {
  try {
    return integrationGit(repo, ['diff', '--name-only', '--diff-filter=U']).split(/\r?\n/).filter(Boolean);
  } catch (_) {
    return [];
  }
}

function integrationConflictMessage(error: any, conflictedPaths: string[]) {
  const failure = integrationGitError(error);
  return conflictedPaths.length ? `${failure} Conflicted paths: ${conflictedPaths.join(', ')}.` : failure;
}

function integrationVerifyLogPath(slug: any, ticket: any) {
  const safeRef = String(ticket.ref || ticket.id || 'submission').replace(/[^a-zA-Z0-9._-]/g, '_');
  const dir = String(dispatchState(ticket)?.evidenceDirectory || '').trim() || path.join(projectDir(slug), 'verification', safeRef);
  ensureDir(dir);
  return path.join(dir, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.log`);
}

// SQ-203 (#20): a mismatch refusal has to show which bytes differ, or it reads as a
// control-plane fault. Every legal pin (EXECUTOR_VERIFY_MAX) fits the display bound in
// full; a captured string is arbitrary, so it is cut there and the first difference is
// shown separately with its context, wherever it falls.
const CAPTURE_COMMAND_DISPLAY_MAX = 1200;
const CAPTURE_COMMAND_DIFF_CONTEXT = 24;

// JSON escapes quotes, backslashes and control characters; escaping every other
// non-ASCII code unit too makes a look-alike or invisible character visible.
function visibleCommandText(value: string) {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function boundedCommandText(value: string) {
  if (value.length <= CAPTURE_COMMAND_DISPLAY_MAX) return visibleCommandText(value);
  return `${visibleCommandText(value.slice(0, CAPTURE_COMMAND_DISPLAY_MAX))} (+${value.length - CAPTURE_COMMAND_DISPLAY_MAX} more characters)`;
}

function firstCommandDifference(pinnedCommand: string, capturedCommand: string) {
  const limit = Math.min(pinnedCommand.length, capturedCommand.length);
  let index = 0;
  while (index < limit && pinnedCommand[index] === capturedCommand[index]) index += 1;
  return index;
}

function captureCommandDetails(pinnedCommand: string, capturedCommand: string) {
  const lines = [`Pinned command: ${boundedCommandText(pinnedCommand)}`, `Captured command: ${boundedCommandText(capturedCommand)}`];
  if (!pinnedCommand) {
    lines.push('No command verifier is pinned for this ticket, so no wrapper capture can match it.');
  } else if (pinnedCommand !== capturedCommand) {
    const at = firstCommandDifference(pinnedCommand, capturedCommand);
    const start = Math.max(0, at - CAPTURE_COMMAND_DIFF_CONTEXT);
    const around = (value: string) => `${start > 0 ? '...' : ''}${visibleCommandText(value.slice(start, at + CAPTURE_COMMAND_DIFF_CONTEXT))}${at + CAPTURE_COMMAND_DIFF_CONTEXT < value.length ? '...' : ''}`;
    lines.push(`First difference at character ${at} (pinned ${pinnedCommand.length} characters, captured ${capturedCommand.length}): pinned ${around(pinnedCommand)} vs captured ${around(capturedCommand)}`);
  }
  return lines.join('\n');
}

function captureCommandMismatchMessage(ticket: any, pinnedCommand: string, capturedCommand: string) {
  return `Verification capture for ${ticket.ref} must use its declared command pinned at dispatch. The command is matched verbatim and expected to run from the worktree root; preserve any \`cd ...\` segment in the pinned command rather than running it from a subdirectory.\n${captureCommandDetails(pinnedCommand, capturedCommand)}`;
}

function amendedVerifierCaptureMessage(ticket: any, pinnedCommand: string, capturedCommand: string) {
  return `Verification capture for ${ticket.ref} used the live ticket verifier, but the verify was amended after dispatch. This dispatch still requires its pinned command.\n${captureCommandDetails(pinnedCommand, capturedCommand)}\nCheckpoint current work, release the claim, and re-dispatch; the recovery dispatch resumes the retained worktree and pins the amended verify. If the work is already verified by other evidence, release the claim and use orchestrator groomClose with deliveryCommit.`;
}

// SQ-223: a live dispatch whose verify was amended after the executor read its briefing.
// The board re-pinned the dispatch, but the executor's briefing still carries the old
// command pre-encoded in its wrapper invocation. The latest amendment that superseded the
// captured command is the evidence that this is a stale briefing, not a retyped command.
function supersededDispatchVerifier(ticket: any, capturedCommand: string) {
  const state = ticket?.dispatch;
  if (!capturedCommand || !state || typeof state !== 'object' || state.terminalAt) return null;
  const trail = Array.isArray(state.verificationAmendments) ? state.verificationAmendments : [];
  for (let index = trail.length - 1; index >= 0; index -= 1) {
    if (String(trail[index]?.oldCommand || '').trim() === capturedCommand) return trail[index];
  }
  return null;
}

// The invocation carries the pin base64-encoded, so a long pin would blow the refusal's
// display bound; past it the executor is sent to the briefing, which prints it in full.
function currentWrapperInvocation(ticket: any, pinnedCommand: string, projectPath?: unknown) {
  const project = String(projectPath || '').trim();
  const wrapper = pinnedCommand && project ? verifyCaptureWrapperCommand(pinnedCommand, ticket.ref, project) : '';
  return wrapper.length <= CAPTURE_COMMAND_DISPLAY_MAX ? wrapper : '';
}

function currentWrapperGuidance(ticket: any, pinnedCommand: string, projectPath?: unknown) {
  const wrapper = currentWrapperInvocation(ticket, pinnedCommand, projectPath);
  return wrapper ? `\nRun the pinned command through: ${wrapper}` : '';
}

function supersededVerifierCaptureMessage(ticket: any, pinnedCommand: string, capturedCommand: string, amendment: any, projectPath?: unknown) {
  const by = String(amendment?.by || '').trim();
  const at = String(amendment?.at || '').trim();
  const wrapper = currentWrapperInvocation(ticket, pinnedCommand, projectPath);
  return [
    `Verification capture for ${ticket.ref} ran a verify that was amended after this dispatch was prepared${at ? ` (${at}` : ''}${by ? `${at ? ', ' : ' ('}by ${by}` : ''}${at || by ? ')' : ''}. The briefing or wrapper invocation you ran from predates the amendment; the board already pins the amended command for this same dispatch, so nothing needs to be released or re-dispatched.`,
    captureCommandDetails(pinnedCommand, capturedCommand),
    wrapper
      ? `Rerun with the current wrapper invocation: ${wrapper}`
      : 'Rerun the verify-capture wrapper with the pinned command above, or fetch the briefing again for the current wrapper invocation.',
  ].join('\n');
}

// SQ-203 (#20): the one comparison of a captured command against the ticket's pin. The
// verify-capture wrapper preflights through recordVerificationCapture({preflight:true}), so
// the wrapper and the recorder resolve the same pin (pinnedVerificationRequirement, including
// a re-pin and the legacy fallback) and apply the same trim-then-verbatim equality. Before
// this the wrapper kept its own dispatch-only pin lookup, so a command it let run could still
// be refused after it passed, with only the bare reason reaching the caller.
function captureCommandRefusal(ticket: any, capturedCommand: unknown, projectPath?: unknown) {
  const pinnedAtDispatch = ticket.dispatch?.verificationRequirement
    || ticket.dispatch?.lifecycleAttempt?.verificationRequirement
    || ticket.lifecycleAttempt?.verificationRequirement;
  const command = String(capturedCommand || '').trim();
  const expectedCommand = String(pinnedVerificationRequirement(ticket).command || '').trim();
  if (expectedCommand && command === expectedCommand) return null;
  const liveCommand = String(ticket.executorVerify || '').trim();
  const superseded = supersededDispatchVerifier(ticket, command);
  const message = superseded && expectedCommand
    ? supersededVerifierCaptureMessage(ticket, expectedCommand, command, superseded, projectPath)
    : pinnedAtDispatch && expectedCommand && liveCommand && command === liveCommand
      ? amendedVerifierCaptureMessage(ticket, expectedCommand, command)
      : `${captureCommandMismatchMessage(ticket, expectedCommand, command)}${currentWrapperGuidance(ticket, expectedCommand, projectPath)}`;
  return { ok: false, reason: 'verification_capture_command_mismatch', ticket, message, pinnedCommand: expectedCommand };
}

function recordVerificationCapture(slug: any, idOrRef: any, capture: any) {
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  // Read-only: answers whether this command would be recorded, and writes nothing.
  if (capture?.preflight === true) {
    return captureCommandRefusal(found, capture?.command, readMeta(slug)?.path) || { ok: true, preflight: true, ticket: found, command: String(capture?.command || '').trim() };
  }
  return withTicketLock(slug, found.id, () => {
    const ticket = getTicket(slug, found.id);
    if (!ticket) return { ok: false, reason: 'not_found' };
    const command = String(capture?.command || '').trim();
    const status = String(capture?.status || '').trim();
    const candidateSource = String(capture?.candidate?.source || '').trim();
    const candidateValue = String(capture?.candidate?.value || '').trim().toLowerCase();
    const refusal = captureCommandRefusal(ticket, command, readMeta(slug)?.path);
    if (refusal) return refusal;
    if (!['passed', 'failed_suite', 'toolchain_missing', 'could_not_run', 'timeout', 'manual', 'attestation', 'skipped', 'failed_check'].includes(status)) {
      return { ok: false, reason: 'invalid_verification_capture_status', ticket, message: `Verification capture for ${ticket.ref} has an invalid status.` };
    }
    if (!candidateSource || !candidateValue) {
      return { ok: false, reason: 'verification_capture_candidate_required', ticket, message: `Verification capture for ${ticket.ref} requires the candidate revision it checked.` };
    }
    const completedAt = String(capture?.completedAt || '').trim();
    if (!Number.isFinite(Date.parse(completedAt))) {
      return { ok: false, reason: 'verification_capture_completion_required', ticket, message: `Verification capture for ${ticket.ref} requires a completion timestamp.` };
    }
    const verified = {
      id: String(capture?.id || crypto.randomUUID()),
      ticket: ticket.ref,
      command,
      status,
      candidate: { source: candidateSource, value: candidateValue },
      dispatchNonce: String(ticket.dispatchNonce || ''),
      completedAt: new Date(completedAt).toISOString(),
      ...(capture?.worktree ? { worktree: String(capture.worktree) } : {}),
      ...(capture?.logPath ? { logPath: String(capture.logPath) } : {}),
      ...(Number.isInteger(capture?.exitCode) ? { exitCode: Number(capture.exitCode) } : {}),
      ...(capture?.shell ? { shell: String(capture.shell) } : {}),
      ...(Number.isFinite(capture?.waitedForSlotMs) ? { waitedForSlotMs: Number(capture.waitedForSlotMs) } : {}),
      ...(Number.isInteger(capture?.queuePosition) ? { queuePosition: Number(capture.queuePosition) } : {}),
    };
    ticket.verificationCaptures = [...recordedVerificationCaptures(ticket), verified].slice(-VERIFICATION_CAPTURE_MAX);
    ticket.updatedAt = new Date().toISOString();
    putTicket(slug, ticket);
    return { ok: true, ticket, capture: verified };
  });
}

function skippedVerification(requirement: any, waiver: any) {
  const validated = validateVerificationWaiver(waiver);
  if ('code' in validated) {
    return {
      kind: requirement.kind,
      status: 'skipped',
      evidence: validated.message,
      command: requirement.command || null,
      failureIdentities: [validated.code],
    };
  }
  return {
    kind: requirement.kind,
    status: 'skipped',
    evidence: validated.reason,
    command: requirement.command || null,
    waiver: validated,
    diagnostics: [verificationWaiverDiagnostic(validated)],
  };
}

function verifyDeliveredSubmission(slug: any, ticket: any, opts?: any) {
  const requirement = pinnedVerificationRequirement(ticket);
  const submitted = ticket.submission?.verificationResult;
  if (submitted && typeof submitted === 'object' && !requirement.command) return submitted;
  if (opts?.skipVerify === true) return skippedVerification(requirement, opts.verificationWaiver);
  if (requirement.kind === 'attestation' || isArtifactSubmission(ticket.submission)) {
    return {
      kind: 'attestation',
      status: 'attestation',
      artifact: ticket.submission?.sourceRevision?.value || requirement.artifact || null,
      evidence: String(ticket.submission?.verify || '').trim(),
    };
  }
  if (requirement.kind === 'manual') {
    return { kind: 'manual', status: 'manual', evidence: String(ticket.submission?.verify || requirement.evidenceContract), command: requirement.command || null };
  }
  if (!requirement.command) {
    return {
      kind: requirement.kind,
      status: 'could_not_run',
      evidence: 'The prepared verification requirement has no executable command.',
      command: null,
      failureIdentities: ['could_not_run:missing-command'],
    };
  }
  const validationError = verifyCommandError(requirement.command);
  if (validationError) {
    return {
      kind: requirement.kind,
      status: 'could_not_run',
      evidence: validationError,
      command: requirement.command,
      failureIdentities: ['could_not_run:invalid-command'],
    };
  }
  const timeoutMilliseconds = normalizeIntegrationVerifyTimeoutMs(boardConfig(slug)?.integrationVerifyTimeoutMs);
  return phasedIntegrationVerification(String(opts?.verifyPhase || 'merged-tree'), opts, requirement, {
    cwd: opts?.cwd || readMeta(slug)?.path,
    timeoutMilliseconds,
    logPath: integrationVerifyLogPath(slug, ticket),
    outputTailBytes: INTEGRATION_VERIFY_OUTPUT_TAIL_BYTES,
  });
}

// Agent-facing: the only supported way to narrow a verify that timed out on a
// pending submission, and which command the retry will run.
function verificationRepinHint(ticket: any, verify: any) {
  if (verify?.status !== 'timeout') return '';
  return ` To narrow it, re-pin the pending submission's verify with update({ref:"${ticket.ref}", verify:"<narrower command>"}) from the orchestrator; the next integrate or groomClose verification then runs the re-pinned command (the update response names it), not the verify recorded at submit.`;
}

function verificationFailureComment(verify: any, ticket?: any) {
  const hint = verificationRepinHint(ticket, verify).trim();
  return [
    `Integration verification returned ${verify.status}.`,
    verify.command ? `Command: ${verify.command}` : null,
    verify.logPath ? `Log: ${verify.logPath}` : null,
    hint || null,
    Array.isArray(verify.failureIdentities) && verify.failureIdentities.length ? `Failures: ${verify.failureIdentities.join(', ')}` : null,
    verify.outputTail ? `Output tail:\n${verify.outputTail}` : null,
  ].filter(Boolean).join('\n');
}

function verifyIntegration(slug: any, idOrRef: any, opts?: any) {
  const ticket = getTicket(slug, idOrRef);
  if (!ticket || !ticket.submission?.integration || ticket.submission.integration.outcome !== 'delivered') {
    return { ok: false, reason: 'delivery_required', ticket };
  }
  const verify = ticket.submission.integration?.verify || verifyDeliveredSubmission(slug, ticket, opts);
  const accepted = verificationAccepted(verify);
  const stored = updateSubmissionIntegration(slug, ticket.id, { verify, outcome: accepted ? 'verified' : verificationOutcome(verify) });
  if (!stored.ok) return stored;
  if (accepted) return { ok: true, ticket: stored.ticket, verify };
  const comment = addComment(slug, ticket.id, { by: String(opts?.by || 'orchestrator'), source: 'integration', body: verificationFailureComment(verify, ticket) });
  return { ok: false, reason: verificationOutcome(verify), ticket: comment.ticket || stored.ticket, verify };
}

function changedIntegrationPaths(repo: string, submission: any) {
  if (Array.isArray(submission.changedPaths) && submission.changedPaths.length) return submission.changedPaths.slice();
  return integrationGit(repo, ['diff', '--name-only', submission.base, submission.commit]).split(/\r?\n/).filter(Boolean);
}

function validateIntegrationSubmission(slug?: any, idOrRef?: any, opts?: any) {
  const ticket = getTicket(slug, idOrRef);
  if (!ticket) return { ok: false, reason: 'not_found' };
  if (!pendingSubmission(ticket)) {
    return { ok: false, reason: 'submission_required', ticket, message: `${ticket.ref} has no submission to integrate.` };
  }
  const candidateReview = candidateReviewRelation(slug, ticket);
  if (candidateReview) {
    if (reviewRelationOutcome(candidateReview) === 'rejected') {
      return {
        ok: false,
        reason: 'candidate_rejected',
        ticket,
        message: `${ticket.ref} candidate was rejected by ${reviewRelationRef(candidateReview)}. Integration is permanently blocked; repair needs fresh ticket, attempt, candidate, and review identities.`,
      };
    }
    const reviewFailure = terminalReviewFailure(ticket, candidateReview);
    if (reviewFailure) {
      return { ok: false, reason: 'candidate_review_required', ticket, message: `${ticket.ref} integration refused; ${reviewFailure}.` };
    }
  }
  const requiredVerification = pinnedVerificationRequirement(ticket);
  if (requiredVerification.command && !isArtifactSubmission(ticket.submission)) {
    const recordedVerify = String(ticket.submission?.verify || '').trim();
    const verifyError = verifyCommandErrors(recordedVerify)[0];
    if (verifyError) {
      return {
        ok: false,
        reason: 'invalid_submission_verify',
        ticket,
        message: `${ticket.ref} integration refused; submission record verify ${JSON.stringify(boundedExcerpt(recordedVerify, 500).text)} is invalid: ${verifyError} This check reads the executor's submission.verify record; update({verify}) re-pins which command integration runs but does not rewrite that record. Re-submit with one runnable command or \`manual: <what you checked>\`.`,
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
      message: `${ticket.ref} integration refused; ${readiness.message}`,
    };
  }
  const project = readMeta(slug);
  let integrationBranch: string | undefined;
  try {
    integrationBranch = String(integrationTarget(slug)?.branch || '').trim() || undefined;
  } catch {
    integrationBranch = undefined;
  }
  let scopeValidation = isArtifactSubmission(ticket.submission)
    ? { ok: true, changedPaths: ticket.submission.changedPaths || [] }
    : commitScope.validateStoredSubmissionRange(project?.path, ticket.submission, ticket.ref, integrationBranch);
  if (!scopeValidation.ok && opts?.deliveryInteractionCommit && scopeValidation.reason === 'reconciled_path_diverged') {
    scopeValidation = Object.assign({}, scopeValidation, { ok: true, reviewedMergedTreeInteraction: true });
  }
  if (!scopeValidation.ok) {
    const outside = Array.isArray(scopeValidation.outside) ? scopeValidation.outside : [];
    if (scopeValidation.reason === 'expected_upstream_diverged') {
      const targetBranch = integrationBranch || scopeValidation.upstream || 'the configured target';
      return {
        ok: false,
        reason: scopeValidation.reason,
        outside,
        ticket,
        scopeValidation,
        message: `${ticket.ref} integration refused; recorded expected upstream ${scopeValidation.upstreamCommit} is no longer reachable from target branch ${targetBranch}. Rework and submit a fresh candidate against current main, or when the work is verified, have the orchestrator record delivery through groomClose with deliveryCommit.`,
      };
    }
    const behindRemote: string[] = Array.isArray((scopeValidation as any).behindRemote) ? (scopeValidation as any).behindRemote : [];
    if (scopeValidation.reason === 'base_not_reachable' && behindRemote.length) {
      // SQ-431: the candidate still descends from a base the remote already
      // holds; only the local branch is behind. Rework would discard intact,
      // possibly already merged, work, so the remedy is a fast-forward.
      const localBranch = String((scopeValidation as any).integrationBranch || integrationBranch || 'the integration branch');
      return {
        ok: false,
        reason: scopeValidation.reason,
        outside,
        ticket,
        scopeValidation,
        message: `${ticket.ref} integration refused; base_not_reachable: local ${localBranch} is behind ${behindRemote.join(', ')}, which already holds submission base ${(scopeValidation as any).base}. Fast-forward local ${localBranch} to ${behindRemote[0]} (from the worktree that has it checked out when a fetch into it refuses), then call integrate again with the same refs. Do not rework or recreate the candidate.`,
      };
    }
    const scopeFailure = scopeValidation.message || (scopeValidation.reason === 'missing_scope_snapshot'
      ? `${ticket.ref} submission has no admitted scope snapshot.`
      : scopeValidation.reason === 'tip_mismatch'
        ? tipMismatchFailure(ticket, scopeValidation, project?.path)
      : outside.length
        ? `${ticket.ref} integration refused; submitted range changes paths outside its admitted scope: ${outside.join(', ')}.`
        : `${ticket.ref} integration refused; submitted range validation failed: ${scopeValidation.reason || 'unknown'}.`);
    return {
      ok: false,
      reason: scopeValidation.reason,
      outside,
      ticket,
      scopeValidation,
      message: `${scopeFailure} Preserve this candidate with rework and submit a fresh candidate against the admitted scope, or close it with supersede_submission after an integrated reviewed replacement.`,
    };
  }
  if (opts?.requireAssembledWave) {
    const waveGate = assembledWaveForDelivery(slug, ticket);
    if (!waveGate.ok) return Object.assign({ ticket }, waveGate);
  }
  if (opts?.requireDeliveredWave && ticket.submission?.wave?.delivery?.state !== 'delivered') {
    return {
      ok: false,
      reason: 'assembled_wave_delivery_required',
      ticket,
      message: `${ticket.ref} requires recorded delivery from its passing assembled wave before integration closure.`,
    };
  }
  return { ok: true, ticket, scopeValidation };
}

function reconciledDeliveryWave(slug: any, ticket: any, revision: any, verification: any) {
  const baseline = ticket.submission?.baseline || sourceRevisionBaseline(ticket);
  return {
    id: `reconciled-${ticket.ref}-${crypto.randomBytes(6).toString('hex')}`,
    baseline,
    participants: [ticket.ref],
    dependencies: {},
    declaredSurfaces: executionScope(slug, ticket),
    state: 'gate_passed',
    gate: { verification, state: 'gate_passed' },
    delivery: { state: 'delivered', revision, verification },
  };
}

function updateSubmissionIntegration(slug: any, id: any, patch: any, submissionPatch?: any) {
  return withTicketLock(slug, id, () => {
    const ticket = getTicket(slug, id);
    if (!ticket || !ticket.submission) return { ok: false, reason: 'submission_required', ticket };
    ticket.submission.integration = Object.assign({}, ticket.submission.integration || {}, patch);
    if (submissionPatch) Object.assign(ticket.submission, submissionPatch);
    ticket.updatedAt = new Date().toISOString();
    putTicket(slug, ticket);
    queueEventNotification(slug, ticket, 'status', 'integration');
    return { ok: true, ticket };
  });
}

// Merged-tree verification with its wall-clock duration recorded, so a timeout
// refusal can state the observed run time next to the effective cap.
function timedIntegrationVerification(requirement: any, options: any) {
  const started = Date.now();
  const result = runProcessVerification(requirement, options);
  return Object.freeze(Object.assign({}, result, { durationMs: Date.now() - started }));
}

/*
 * An integration gate is the longest silence an integrate produces, and a single
 * delivery can run two of them (the candidate gate, then the merged-tree gate).
 * Reporting the transition into and out of each one is what keeps a watching MCP
 * client's idle timer alive without defeating it: these fire on phase changes, so
 * a gate that wedges inside one phase still goes quiet and still times out
 * (SQ-355). opts.onVerifyPhase is optional; the CLI passes nothing.
 */
function reportVerificationPhase(opts: any, event: any) {
  const report = opts?.onVerifyPhase;
  if (typeof report !== 'function') return;
  try {
    report(event);
  } catch (_) {
    // Reporting progress must never fail the gate it is describing.
  }
}

function phasedIntegrationVerification(phase: string, opts: any, requirement: any, options: any) {
  reportVerificationPhase(opts, { phase, state: 'started', command: requirement?.command || null });
  const verification = timedIntegrationVerification(requirement, options);
  reportVerificationPhase(opts, {
    phase,
    state: 'finished',
    command: requirement?.command || null,
    status: verification?.status || null,
    durationMs: verification?.durationMs ?? null,
  });
  return verification;
}

// Appends the board-config recovery route when the runner stopped a verify at
// the integration cap; any other message is returned unchanged.
function withVerificationTimeoutGuidance(slug: any, message: any, verify: any) {
  const guidance = verificationTimeoutGuidance(verify, boardConfig(slug)?.integrationVerifyTimeoutMaxMs);
  if (!guidance) return message;
  return message ? `${message} ${guidance}` : guidance;
}

function integrationFailure(slug: any, ticket: any, patch: any) {
  if (patch?.verify?.status === 'timeout') patch = Object.assign({}, patch, { message: withVerificationTimeoutGuidance(slug, patch.message, patch.verify) });
  updateSubmissionIntegration(slug, ticket.id, Object.assign({ outcome: 'failed', completedAt: new Date().toISOString() }, patch));
  return Object.assign({ ok: false, ticket: getTicket(slug, ticket.id) }, patch);
}

function deliveryRecordFailure(ticket: any, delivery: any, error: any) {
  const detail = error?.message || String(error || 'unknown board write error');
  return {
    ok: false,
    reason: 'delivery_record_failed',
    ticket,
    delivery,
    message: `Delivered ${delivery.commit} to ${delivery.targetBranch} at ${delivery.resultingHead}; board record failed: ${detail}`,
  };
}

function integrationTargetCheckoutState(repo: string) {
  return integrationGit(repo, ['status', '--porcelain=v2', '--untracked-files=all']).split(/\r?\n/).filter(Boolean);
}

function integrationTargetCheckoutPath(entry: string) {
  if (/^[?!] /.test(entry)) return entry.slice(2);
  const fieldsBeforePath = entry.startsWith('1 ') ? 8 : entry.startsWith('2 ') ? 9 : entry.startsWith('u ') ? 10 : 0;
  return fieldsBeforePath ? entry.split(' ', fieldsBeforePath + 1)[fieldsBeforePath]?.split('\t')[0] || entry : entry;
}

function integrationTargetDirtyMessage(mode: string, checkoutState: string[]) {
  const paths = checkoutState.slice(0, INTEGRATION_TARGET_DIRTY_PATH_LIMIT).map(integrationTargetCheckoutPath);
  const remaining = checkoutState.length - paths.length;
  return `${mode} refused; integration target has pending checkout state: ${paths.join(', ')}${remaining > 0 ? `, and ${remaining} more` : ''}.`;
}

function integrationOperationResidue(repo: string) {
  return ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'].filter((reference) => {
    const operationPath = integrationGit(repo, ['rev-parse', '--git-path', reference]);
    return fs.existsSync(operationPath);
  });
}

function restoreCleanIntegrationCheckout(repo: string, before: string) {
  integrationGit(repo, ['reset', '--merge', before]);
  const resultingHead = integrationGit(repo, ['rev-parse', 'HEAD']);
  const checkoutState = integrationTargetCheckoutState(repo);
  const operationResidue = integrationOperationResidue(repo);
  if (resultingHead !== before || checkoutState.length || operationResidue.length) {
    throw new Error(`Expected clean checkout at ${before}; HEAD is ${resultingHead}, status has ${checkoutState.length} entries, operation residue: ${operationResidue.join(', ') || 'none'}.`);
  }
}

function deliveryResultIsReachable(repo: string, deliveryHead: string, currentHead: string) {
  try {
    integrationGit(repo, ['merge-base', '--is-ancestor', deliveryHead, currentHead]);
    return true;
  } catch (error: any) {
    if (error?.status === 1) return false;
    throw error;
  }
}

function rejectedPostMergeRollbackMessage(repo: string, before: string, deliveryHead: string, targetBranch: string, currentHead: string) {
  if (deliveryResultIsReachable(repo, deliveryHead, currentHead)) {
    return `Automatic rollback refused: ${targetBranch} STILL CONTAINS the delivered merge ${deliveryHead} at ${currentHead}, so Sidequest will not discard commits after it. Manual recovery: inspect ${targetBranch}, then reset it to the recorded pre-merge head ${before} only when that is safe.`;
  }
  return `Automatic rollback refused: ${targetBranch} no longer contains the delivered merge ${deliveryHead}; it now points at ${currentHead}. Manual recovery: inspect ${targetBranch} and recover it from the recorded pre-merge head ${before}.`;
}

function restorePostMergeVerificationCheckout(repo: string, before: string, deliveryHead: string, targetBranch: string, mode: string) {
  const currentBranch = integrationGit(repo, ['branch', '--show-current']);
  const currentHead = integrationGit(repo, ['rev-parse', 'HEAD']);
  const branchHead = integrationGit(repo, ['rev-parse', '--verify', `refs/heads/${targetBranch}^{commit}`]);
  const mergeBase = mode === 'merge' ? integrationGit(repo, ['rev-parse', `${deliveryHead}^1`]) : before;
  if (currentBranch !== targetBranch || currentHead !== deliveryHead || branchHead !== deliveryHead || mergeBase !== before) {
    throw new Error(rejectedPostMergeRollbackMessage(repo, before, deliveryHead, targetBranch, currentHead));
  }
  integrationGit(repo, ['reset', '--hard', before]);
  const resultingHead = integrationGit(repo, ['rev-parse', 'HEAD']);
  const checkoutState = integrationTargetCheckoutState(repo);
  const operationResidue = integrationOperationResidue(repo);
  if (resultingHead !== before || checkoutState.length || operationResidue.length) {
    throw new Error(`Expected clean hard-reset checkout at ${before}; HEAD is ${resultingHead}, status has ${checkoutState.length} entries, operation residue: ${operationResidue.join(', ') || 'none'}.`);
  }
  return { strategy: 'hard-reset-delivery-head', before, deliveryHead, targetBranch };
}

// SQ-474: local delivery guards and advances the checkout that has the target branch checked out,
// which the documented flow makes a clean linked integration worktree while the registered project
// tree stays on its own branch with work in progress. Git lets only one worktree hold a branch, so
// that checkout is unambiguous. A registered tree already on the branch is returned as given, and
// with no live worktree on the branch the registered tree is returned so the branch check still
// refuses branch_not_checked_out there. The publish lock is unaffected: it lives in the common dir.
function resolveDeliveryCheckout(projectPath: string, branch: string) {
  const wanted = `refs/heads/${branch}`;
  let listing: string;
  try {
    listing = integrationGit(projectPath, ['worktree', 'list', '--porcelain']);
  } catch (_: any) {
    return projectPath;
  }
  for (const block of listing.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const worktree = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
    const checkedOut = lines.find((line) => line.startsWith('branch '))?.slice('branch '.length);
    if (!worktree || checkedOut !== wanted || lines.includes('bare')) continue;
    if (lines.some((line) => line === 'prunable' || line.startsWith('prunable ')) || !fs.existsSync(worktree)) continue;
    try {
      if (fs.realpathSync(worktree) === fs.realpathSync(projectPath)) return projectPath;
    } catch (_: any) {
      continue;
    }
    return worktree;
  }
  return projectPath;
}

function deliveryLockPath(repo: string) {
  return path.resolve(repo, integrationGit(repo, ['rev-parse', '--git-common-dir']), 'sidequest-delivery.lock');
}

function deliveryInProgress(ticket: any) {
  return {
    ok: false,
    reason: 'delivery_in_progress',
    ticket,
    message: `Integration is already delivering another submission into this checkout. Retry ${ticket.ref} after that delivery finishes.`,
  };
}

function postMergeVerificationFailure(slug: any, ticket: any, verify: any, repo: string, mode: string, before: string, deliveryHead: string, targetBranch: string) {
  const verificationMessage = `${ticket.ref} verification returned ${verify.status} after ${mode} delivery: ${verify.command || `verification ${verify.status}`}. Log: ${verify.logPath || 'not created'}.${verificationRepinHint(ticket, verify)}`;
  try {
    const rollback = restorePostMergeVerificationCheckout(repo, before, deliveryHead, targetBranch, mode);
    return integrationFailure(slug, ticket, {
      reason: `${verificationOutcome(verify)}_post_merge`,
      before,
      deliveryHead,
      rollback,
      verify,
      message: `${verificationMessage} Sidequest rolled back delivery ${deliveryHead} to the recorded pre-merge head ${before} after verification changed tracked files.`,
    });
  } catch (error: any) {
    return integrationFailure(slug, ticket, {
      reason: `${verificationOutcome(verify)}_post_merge_rollback_failed`,
      before,
      deliveryHead,
      rollback: { strategy: 'refused', before, deliveryHead, targetBranch },
      verify,
      message: `${verificationMessage} Rollback failed: ${integrationGitError(error)}`,
    });
  }
}

function submissionUsesGit(ticket?: any) {
  return !isArtifactSubmission(ticket?.submission) || ticket.submission.projectCapabilities?.git !== false;
}

function integrateArtifactSubmission(slug: any, ticket: any, opts?: any) {
  const submission = ticket.submission;
  const capabilities = submission.projectCapabilities || {};
  const changedPaths = changedIntegrationPaths('', submission);
  const verify = verifyDeliveredSubmission(slug, ticket, opts);
  if (capabilities.process === false && verify.status !== 'attestation') {
    return integrationFailure(slug, ticket, {
      reason: 'artifact_attestation_required',
      verify,
      message: `${ticket.ref} requires attestation or review evidence for integration without process capability.`,
    });
  }
  if (!verificationAccepted(verify)) {
    return integrationFailure(slug, ticket, {
      reason: `${verificationOutcome(verify)}_delivery`,
      verify,
      message: `${ticket.ref} delivery verification returned ${verify.status}.`,
    });
  }
  const delivery = recordTicketWaveDelivery(slug, ticket, submission.sourceRevision, verify);
  if (!delivery.ok) return integrationFailure(slug, ticket, { reason: delivery.reason, verify, message: delivery.message });
  const integratedAt = new Date().toISOString();
  const integration = {
    mode: 'source-revision',
    sourceRevision: submission.sourceRevision,
    changedPaths,
    deliveredFiles: changedPaths,
    verify,
    outcome: 'delivered',
    recordedAt: integratedAt,
    deliveredAt: integratedAt,
    verifiedAt: integratedAt,
  };
  const recorded = updateSubmissionIntegration(slug, ticket.id, integration);
  return recorded.ok ? { ok: true, ticket: recorded.ticket, integration: recorded.ticket.submission.integration } : recorded;
}

function patchIdForCommit(repo: string, commit: string) {
  const parent = integrationGit(repo, ['rev-parse', `${commit}^`]);
  return patchIdForDiff(repo, parent, commit);
}

function patchIdForDiff(repo: string, from: string, commit: string) {
  const patch = execFileSync('git', ['diff', '--no-ext-diff', '--unified=0', from, commit], {
    cwd: repo,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const result = spawnSync('git', ['patch-id', '--stable'], {
    cwd: repo,
    encoding: 'utf8',
    input: patch,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (result?.status !== 0) throw new Error(String(result?.stderr || result?.error?.message || 'could not calculate patch identity'));
  const patchId = String(result.stdout || '').trim().split(/\s+/)[0] || '';
  if (!/^[0-9a-f]{40}$/i.test(patchId)) throw new Error(`could not calculate a content identity for ${commit}`);
  return patchId.toLowerCase();
}

function deliveryContainsSubmittedContent(repo: string, submission: any, deliveryCommit: string) {
  const candidate = String(submission.commit || '').toLowerCase();
  try {
    integrationGit(repo, ['merge-base', '--is-ancestor', candidate, deliveryCommit]);
    return { ok: true, evidence: 'candidate_ancestor' };
  } catch (error: any) {
    if (error?.status !== 1) throw error;
  }
  const commonBase = integrationGit(repo, ['merge-base', candidate, deliveryCommit]);
  const deliveredCommits = integrationGit(repo, ['rev-list', '--reverse', `${commonBase}..${deliveryCommit}`]).split(/\r?\n/).filter(Boolean);
  const deliveredPatchIds = new Set(deliveredCommits.map((commit: string) => patchIdForCommit(repo, commit)));
  const candidateCommits = Array.isArray(submission.commits) && submission.commits.length ? submission.commits : [candidate];
  const missing = candidateCommits.filter((commit: any) => !deliveredPatchIds.has(patchIdForCommit(repo, String(commit))));
  if (!missing.length) return { ok: true, evidence: 'equivalent_patches' };
  // A squash merge of a multi-commit candidate is one commit whose patch-id is
  // the combined diff, so no individual candidate commit's patch-id can match
  // even when the delivered content is identical (SQ-236). Fall back to the
  // invariant this check exists for: every path the candidate range changed
  // holds, in the delivery commit, exactly the content it has at the
  // candidate tip.
  if (squashedCandidateContentPreserved(repo, String(candidateCommits[0]), candidate, deliveryCommit)) {
    return { ok: true, evidence: 'squashed_candidate_content' };
  }
  return { ok: false, missing };
}

function objectAtPath(repo: string, revision: string, file: string) {
  try {
    return integrationGit(repo, ['rev-parse', '--verify', '--quiet', `${revision}:${file}`]).toLowerCase() || null;
  } catch (_) {
    return null;
  }
}

function squashedCandidateContentPreserved(repo: string, firstCommit: string, candidate: string, deliveryCommit: string) {
  const base = resolveCommitOrNull(repo, `${firstCommit}^`);
  if (!base) return false;
  // The delivery must sit on the candidate's own base line; content that
  // merely happens to match on an unrelated history is not this candidate.
  if (!isAncestorCommit(repo, base, deliveryCommit)) return false;
  const paths = integrationGit(repo, ['diff', '--name-only', base, candidate]).split(/\r?\n/).filter(Boolean);
  if (!paths.length) return false;
  return paths.every((file: string) => objectAtPath(repo, candidate, file) === objectAtPath(repo, deliveryCommit, file));
}

function resolveCommitOrNull(repo: string, revision: string) {
  try {
    return integrationGit(repo, ['rev-parse', '--verify', '--quiet', `${revision}^{commit}`]).toLowerCase() || null;
  } catch (_) {
    return null;
  }
}

function isAncestorCommit(repo: string, ancestor: string, descendant: string) {
  try {
    integrationGit(repo, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch (error: any) {
    if (error?.status === 1) return false;
    throw error;
  }
}

// SQ-81: a release fragment written after a green capture moves the tip, and the capture is
// bound to the commit it ran on. The carry is checked, not trusted: an earlier captured
// candidate is inherited only when it is an ancestor of the submitted candidate AND every
// path in their diff sits under `.release/unreleased/`. A fragment plus any other path in the
// same range (renames counted as both sides) carries nothing. Any git failure carries nothing.
const RELEASE_FRAGMENT_DIR = '.release/unreleased/';

function releaseFragmentOnlyAncestors(repo: string | null, captures: any[], submitted: string): string[] {
  const target = String(submitted || '').trim().toLowerCase();
  if (!repo || !SUBMISSION_COMMIT_RE.test(target)) return [];
  const carried: string[] = [];
  const seen = new Set<string>();
  for (const capture of captures) {
    if (capture?.candidate?.source !== 'git') continue;
    const value = String(capture.candidate.value || '').trim().toLowerCase();
    if (!SUBMISSION_COMMIT_RE.test(value) || value === target || seen.has(value)) continue;
    seen.add(value);
    try {
      if (!isAncestorCommit(repo, value, target)) continue;
      const changed = integrationGit(repo, ['diff', '--name-only', '--no-renames', '-z', value, target]).split('\0').filter(Boolean);
      if (changed.length && changed.every((file: string) => file.startsWith(RELEASE_FRAGMENT_DIR) && file.length > RELEASE_FRAGMENT_DIR.length)) carried.push(value);
    } catch (_) {
      continue;
    }
  }
  return carried;
}

function captureCarryRepo(slug: any, opts: any): string | null {
  const worktree = String(opts?.worktree || '').trim();
  if (worktree && path.isAbsolute(worktree) && fs.existsSync(worktree)) return worktree;
  const projectPath = String(readMeta(slug)?.path || '').trim();
  return projectPath && fs.existsSync(projectPath) ? projectPath : null;
}

// A reviewed candidate descendant is a commit the reviewer made ON TOP of the
// pinned candidate (for example a one-line fix found in review), touching only
// submitted paths. It is typically delivered as a squash of candidate plus fix,
// so neither commit is reachable from the target and the delivered content is
// the descendant's, not the candidate's. Returns applicable:false when the
// named interaction is not such a descendant, so the caller keeps its
// candidate-only refusal (and the landed-source interaction shape).
function reviewedCandidateDescendant(repo: string, ticket: any, requestedInteraction: any) {
  const interaction = String(requestedInteraction || '').trim();
  if (!interaction || !SUBMISSION_COMMIT_RE.test(interaction)) return { applicable: false };
  const candidate = String(ticket.submission?.commit || '').toLowerCase();
  const interactionCommit = resolveCommitOrNull(repo, interaction);
  if (!candidate || !interactionCommit || interactionCommit === candidate) return { applicable: false, interactionCommit };
  if (!isAncestorCommit(repo, candidate, interactionCommit)) return { applicable: false, interactionCommit };
  const paths = integrationGit(repo, ['diff', '--name-only', candidate, interactionCommit]).split(/\r?\n/).filter(Boolean);
  if (!paths.length) {
    return {
      applicable: true,
      ok: false,
      reason: 'delivery_interaction_required',
      message: `${ticket.ref} reviewed descendant ${interactionCommit} does not change the pinned candidate ${candidate}.`,
    };
  }
  const submittedPaths = changedIntegrationPaths(repo, ticket.submission);
  const unrelatedPaths = paths.filter((file: string) => !isInScope(file, submittedPaths));
  if (unrelatedPaths.length) {
    return {
      applicable: true,
      ok: false,
      reason: 'delivery_interaction_outside_candidate',
      unrelatedPaths,
      message: `${ticket.ref} reviewed descendant ${interactionCommit} changes paths outside the submitted candidate: ${unrelatedPaths.join(', ')}. Record that work through its own reviewed delivery.`,
    };
  }
  return { applicable: true, ok: true, interaction: { commit: interactionCommit, paths } };
}

// Does a reachable delivery carry the reviewed descendant's content? Accepts
// the descendant (or a merge of it) being an ancestor, every reviewed commit
// replayed as an equivalent patch, or one delivered commit equivalent to the
// descendant's whole change since it forked from the delivery line (a squash).
function deliveryContainsReviewedDescendant(repo: string, submission: any, interactionCommit: string, deliveryCommit: string) {
  if (isAncestorCommit(repo, interactionCommit, deliveryCommit)) return { ok: true, evidence: 'candidate_ancestor' };
  const candidate = String(submission.commit || '').toLowerCase();
  const commonBase = integrationGit(repo, ['merge-base', interactionCommit, deliveryCommit]);
  const deliveredCommits = integrationGit(repo, ['rev-list', '--reverse', `${commonBase}..${deliveryCommit}`]).split(/\r?\n/).filter(Boolean);
  const deliveredPatchIds = new Set(deliveredCommits.map((commit: string) => patchIdForCommit(repo, commit)));
  const candidateCommits = Array.isArray(submission.commits) && submission.commits.length ? submission.commits.map(String) : [candidate];
  const reviewCommits = integrationGit(repo, ['rev-list', '--reverse', `${candidate}..${interactionCommit}`]).split(/\r?\n/).filter(Boolean);
  const reviewedCommits = [...candidateCommits, ...reviewCommits];
  if (reviewedCommits.every((commit: string) => deliveredPatchIds.has(patchIdForCommit(repo, commit)))) {
    return { ok: true, evidence: 'equivalent_patches' };
  }
  if (deliveredPatchIds.has(patchIdForDiff(repo, commonBase, interactionCommit))) {
    return { ok: true, evidence: 'equivalent_patches' };
  }
  return { ok: false, missing: [interactionCommit] };
}

function reviewedMergedTreeInteraction(repo: string, ticket: any, sourceCommit: string, resultingHead: string, requestedInteraction: any) {
  const interaction = String(requestedInteraction || '').trim();
  if (!interaction) return { ok: true, interaction: null };
  if (!SUBMISSION_COMMIT_RE.test(interaction)) {
    return {
      ok: false,
      reason: 'delivery_interaction_required',
      message: `${ticket.ref} reviewed interaction delivery requires a commit hash for deliveryInteractionCommit.`,
    };
  }
  const interactionCommit = integrationGit(repo, ['rev-parse', '--verify', `${interaction}^{commit}`]).toLowerCase();
  if (interactionCommit === sourceCommit) {
    return {
      ok: false,
      reason: 'delivery_interaction_required',
      message: `${ticket.ref} reviewed interaction delivery requires a commit after source ${sourceCommit}.`,
    };
  }
  for (const [commit, label] of [[sourceCommit, 'source'], [interactionCommit, 'interaction']]) {
    try {
      integrationGit(repo, ['merge-base', '--is-ancestor', commit, resultingHead]);
    } catch (error: any) {
      if (error?.status === 1) {
        return {
          ok: false,
          reason: 'delivery_interaction_not_reachable',
          message: `${ticket.ref} reviewed interaction delivery requires its ${label} commit ${commit} to be reachable from ${resultingHead}.`,
        };
      }
      throw error;
    }
  }
  try {
    integrationGit(repo, ['merge-base', '--is-ancestor', sourceCommit, interactionCommit]);
  } catch (error: any) {
    if (error?.status === 1) {
      return {
        ok: false,
        reason: 'delivery_interaction_not_descendant',
        message: `${ticket.ref} reviewed interaction ${interactionCommit} must descend from delivered source ${sourceCommit}.`,
      };
    }
    throw error;
  }
  const interactionPaths = integrationGit(repo, ['diff', '--name-only', sourceCommit, interactionCommit]).split(/\r?\n/).filter(Boolean);
  if (!interactionPaths.length) {
    return {
      ok: false,
      reason: 'delivery_interaction_required',
      message: `${ticket.ref} reviewed interaction ${interactionCommit} did not change the delivered source tree.`,
    };
  }
  const submittedPaths = changedIntegrationPaths(repo, ticket.submission);
  const unrelatedPaths = interactionPaths.filter((file: string) => !isInScope(file, submittedPaths));
  if (unrelatedPaths.length) {
    return {
      ok: false,
      reason: 'delivery_interaction_outside_candidate',
      unrelatedPaths,
      message: `${ticket.ref} reviewed interaction ${interactionCommit} changes paths outside the submitted candidate: ${unrelatedPaths.join(', ')}. Record that work through its own reviewed delivery.`,
    };
  }
  return { ok: true, interaction: { commit: interactionCommit, paths: interactionPaths } };
}

function pinnedCandidateMatches(repo: string, ticket: any, candidate: string) {
  try {
    const pinnedCommit = integrationGit(repo, ['rev-parse', '--verify', `${submissionGitRef(ticket)}^{commit}`]).toLowerCase();
    return pinnedCommit === candidate;
  } catch (_) {
    return false;
  }
}

function workingTreeContainsSubmittedContent(repo: string, submission: any, candidate: string, extraPaths: string[] = []) {
  const missing: string[] = [];
  for (const file of Array.from(new Set([...changedIntegrationPaths(repo, submission), ...extraPaths]))) {
    let candidateContents: Buffer | null;
    try {
      candidateContents = execFileSync('git', ['show', `${candidate}:${file}`], {
        cwd: repo,
        encoding: 'buffer',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error: any) {
      if (error?.status !== 128) throw error;
      candidateContents = null;
    }
    const workingPath = path.join(repo, file);
    const workingContents = fs.existsSync(workingPath) ? fs.readFileSync(workingPath) : null;
    if (candidateContents === null ? workingContents !== null : workingContents === null || !candidateContents.equals(workingContents)) {
      missing.push(file);
    }
  }
  return missing.length ? { ok: false, missing } : { ok: true, evidence: 'working_tree_matches_candidate' };
}

// SQ-322: a manual delivery of a non-reachable pinned candidate (a forge PR
// squash-merged its head) is first checked against the integration working
// tree. Once a LATER commit changes a submitted path, that tree can never
// match again, though the candidate did land. Prove the delivery at the point
// it landed instead: the oldest commit on the integration branch's first-parent
// history, after the candidate forked from it, whose every submitted path holds
// exactly the content commit's object (deletions included). A fork point that
// already holds that content proves nothing, so it never matches; a delivery
// that no branch commit ever carried is still refused.
function landedCommitWithContent(repo: string, submission: any, contentCommit: string, head: string, extraPaths: string[] = []) {
  const candidate = String(submission.commit || '').toLowerCase();
  let forkPoint: string;
  try {
    forkPoint = integrationGit(repo, ['merge-base', candidate, head]).toLowerCase();
  } catch (error: any) {
    if (error?.status === 1) return null;
    throw error;
  }
  if (!forkPoint) return null;
  const paths: string[] = Array.from(new Set([...changedIntegrationPaths(repo, submission), ...extraPaths]));
  // cat-file reads one object name per line; a path with a line break cannot be asked.
  if (!paths.length || paths.some((file) => /[\r\n]/.test(file))) return null;
  const expected = paths.map((file) => objectAtPath(repo, contentCommit, file));
  if (paths.every((file, index) => objectAtPath(repo, forkPoint, file) === expected[index])) return null;
  const history = integrationGit(repo, ['rev-list', '--first-parent', '--reverse', head, `^${forkPoint}`]).split(/\r?\n/).filter(Boolean);
  if (!history.length) return null;
  const lines = history.flatMap((commit: string) => paths.map((file) => `${commit}:${file}`));
  const objects = execFileSync('git', ['cat-file', '--batch-check=%(objectname)'], {
    cwd: repo,
    encoding: 'utf8',
    input: `${lines.join('\n')}\n`,
    timeout: 120_000,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  }).split(/\r?\n/).slice(0, lines.length).map((line: string) => {
    const object = line.trim().toLowerCase();
    return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(object) ? object : null;
  });
  for (let index = 0; index < history.length; index += 1) {
    const offset = index * paths.length;
    if (expected.every((object, pathIndex) => objects[offset + pathIndex] === object)) return history[index]!.toLowerCase();
  }
  return null;
}

// SQ-383 (SQ-366 fix 3, the SQ-236 residual case): a forge squash-merges the candidate onto
// whatever the target had become by then, so a submitted path that the target edited
// concurrently lands as the MERGE of both edits. Neither the candidate's exact content nor its
// patch-id ever appears on the target, and the exact-content proofs above can never match. Accept
// `squashCommit` as the delivery of `contentCommit` only when it is provably that merge and
// nothing else: it does not predate the candidate, its first-parent diff touches submitted paths
// only, and on every submitted path it holds exactly what a CLEAN 3-way merge of the candidate
// onto that first parent produces. A conflicted merge, an extra path, or any edit beyond the merge
// is refused. `mergedPaths` names the paths whose landed content differs from the candidate's,
// which is the evidence a reviewer needs to see what the forge folded in.
function forgeSquashOfCandidate(repo: string, submission: any, contentCommit: string, squashCommit: string, extraPaths: string[] = []) {
  const paths: string[] = Array.from(new Set([...changedIntegrationPaths(repo, submission), ...extraPaths]));
  if (!paths.length) return null;
  const parent = resolveCommitOrNull(repo, `${squashCommit}^1`);
  if (!parent) return null;
  if (isAncestorCommit(repo, squashCommit, contentCommit)) return null;
  const touched = integrationGit(repo, ['diff', '--name-only', '--no-renames', parent, squashCommit]).split(/\r?\n/).filter(Boolean);
  if (!touched.length || touched.some((file: string) => !paths.includes(file))) return null;
  let mergedTree: string;
  try {
    mergedTree = String(integrationGit(repo, ['merge-tree', '--write-tree', '--no-messages', parent, contentCommit]).split(/\r?\n/)[0] || '').trim();
  } catch (error: any) {
    // merge-tree exits 1 when the merge conflicts: the forge resolved something by hand, and a
    // hand resolution is not provably the candidate's content.
    if (error?.status === 1) return null;
    throw error;
  }
  if (!mergedTree) return null;
  const mergedPaths: string[] = [];
  for (const file of paths) {
    const merged = objectAtPath(repo, mergedTree, file);
    if (merged !== objectAtPath(repo, squashCommit, file)) return null;
    if (merged !== objectAtPath(repo, contentCommit, file)) mergedPaths.push(file);
  }
  return { landingCommit: squashCommit.toLowerCase(), parent: parent.toLowerCase(), mergedPaths: mergedPaths.sort() };
}

// The target's first-parent history since the candidate forked from it, oldest first: the only
// commits a forge squash of this candidate can be.
function firstParentSinceFork(repo: string, submission: any, head: string) {
  const candidate = String(submission.commit || '').toLowerCase();
  let forkPoint: string;
  try {
    forkPoint = integrationGit(repo, ['merge-base', candidate, head]).toLowerCase();
  } catch (error: any) {
    if (error?.status === 1) return [];
    throw error;
  }
  if (!forkPoint) return [];
  return integrationGit(repo, ['rev-list', '--first-parent', '--reverse', head, `^${forkPoint}`]).split(/\r?\n/).filter(Boolean).map((commit: string) => commit.toLowerCase());
}

// A named delivery commit is a forge squash only when it sits on the target's first-parent line.
function forgeSquashDelivery(repo: string, submission: any, contentCommit: string, deliveryCommit: string, head: string, extraPaths: string[] = []) {
  if (!firstParentSinceFork(repo, submission, head).includes(deliveryCommit.toLowerCase())) return null;
  return forgeSquashOfCandidate(repo, submission, contentCommit, deliveryCommit, extraPaths);
}

// A manual delivery that names only the pinned candidate: find its forge squash on the target.
function forgeSquashOnHistory(repo: string, submission: any, contentCommit: string, head: string, extraPaths: string[] = []) {
  for (const commit of firstParentSinceFork(repo, submission, head)) {
    const found = forgeSquashOfCandidate(repo, submission, contentCommit, commit, extraPaths);
    if (found) return found;
  }
  return null;
}

function workingTreeDeliveryPaths(repo: string) {
  const tracked = integrationGit(repo, ['diff', '--name-only', 'HEAD']).split(/\r?\n/).filter(Boolean);
  const untracked = integrationGit(repo, ['ls-files', '--others', '--exclude-standard']).split(/\r?\n/).filter(Boolean);
  return Array.from(new Set([...tracked, ...untracked]));
}

function workingTreeDeliveryMethod(value: any) {
  const method = String(value || '').trim();
  return WORKING_TREE_DELIVERY_METHODS.has(method) ? method : null;
}

// Git allows a branch to be checked out in at most one worktree at a time, so if the
// canonical project root is not on the target branch, the one place its live state
// could still be read from is whichever linked worktree (if any) has it checked out.
// Returns that worktree's absolute path, or null when no worktree of this repo has it.
//
// SQ-344: a worktree whose directory was deleted without `git worktree remove` still holds
// the branch administratively, and git reports it as `prunable` — or, when it was locked,
// as `locked` with no prunable line at all. Both describe a path that may no longer exist,
// and git prints either one AFTER the `branch` line, so the record has to be read whole
// before it can be judged. Returning such a path spawns git into a missing cwd and refuses
// the delivery as `delivery_evidence_unavailable`, blaming the evidence for a stale
// registration. Falling through to null leaves the caller on the registered checkout, where
// targetBranchMergedIntoHead can still accept a legitimate delivery and an illegitimate one
// earns the accurate `branch_not_checked_out`.
function integrationWorktreeForBranch(repo: string, branch: string) {
  let listing: string;
  try {
    listing = integrationGit(repo, ['worktree', 'list', '--porcelain']);
  } catch (_) {
    return null;
  }
  const targetRef = `refs/heads/${branch}`;
  const live = parseWorktreeList(listing).find((entry: any) => (
    entry.branch === targetRef && !entry.prunable && !entry.locked
  ));
  return live ? live.worktree : null;
}

// Accepts a manual delivery recorded on the checked-out branch once the ticket's target
// branch has merged into it — either the target branch's own tip (when it still resolves
// locally) or the delivered commit itself is an ancestor of HEAD. This is the SQ-158 case:
// a wave branch's PR merges into main, the board's canonical checkout moves on to main, and
// recording that external delivery should not require checking out a now-dead branch, the
// way SQ-99 already accepts a reviewed descendant standing in for a diverged pinned candidate.
function targetBranchMergedIntoHead(repo: string, branch: string, deliveryCommit: string, head: string) {
  const candidates = [deliveryCommit];
  try {
    candidates.push(integrationGit(repo, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]).toLowerCase());
  } catch (_) {
    // Branch may already be gone locally (e.g. GitHub's post-merge branch cleanup).
  }
  return candidates.some((commit) => {
    try {
      integrationGit(repo, ['merge-base', '--is-ancestor', commit, head]);
      return true;
    } catch (error: any) {
      if (error?.status === 1) return false;
      throw error;
    }
  });
}

// SQ-275: delivery-commit verification runs in a detached scratch worktree at that commit, so
// recording a delivery never runs a verifier with cwd in the user's checkout and never moves it.
// SQ-529: the scratch checkout is provisioned like every other worktree the board verifies in
// (worktreeDependencyPaths, then worktreeSetup), so a verify that needs installed dependencies
// runs instead of refusing toolchain_missing. A provisioning failure returns
// { provisioningProblem } and no verifier runs.
function verifyInScratchWorktree(slug: any, repo: string, commit: string, run: (cwd: string) => any) {
  const scratch = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'sq-delivery-verify-'));
  try {
    addIntegrationWorktree(repo, ['--detach', '--force', scratch, commit]);
    const config = boardConfig(slug) || {};
    let setupFailure: any;
    try {
      setupFailure = provisionWorktreeSync(repo, scratch, config, { setupTimeoutMs: normalizeIntegrationVerifyTimeoutMs(config.integrationVerifyTimeoutMs) });
    } catch (error: any) {
      return { provisioningProblem: `could not provision the verification checkout: ${error?.message || error}.` };
    }
    if (setupFailure) {
      const { command, reason, stderrTail } = setupFailure;
      return { provisioningProblem: `verification checkout setup ${JSON.stringify(command)} ${reason}.${stderrTail ? ` ${stderrTail}` : ''} Fix the configured worktreeSetup and retry.` };
    }
    return run(scratch);
  } finally {
    try { integrationGit(repo, ['worktree', 'remove', '--force', scratch]); } catch (_) { /* pruned below */ }
    try { fs.rmSync(scratch, { recursive: true, force: true }); } catch (_) { /* best effort */ }
    try { integrationGit(repo, ['worktree', 'prune']); } catch (_) { /* best effort */ }
  }
}

// SQ-407: deliveries proven by equivalence rather than exact content. A rebased or cherry-picked
// candidate keeps its patches but not its commits; a folded landing carries the candidate's diff
// inside a larger commit; a candidate landed and then edited by later target commits no longer
// matches its tip anywhere. Every route names the target commits carrying the work, and each must
// be reachable from the landed head, which on a remote-mode board is the remote's live tip
// (SQ-275), so a commit present only on this machine never counts as a landing.
const ATTESTED_DELIVERY_METHOD = 'attested';
const EQUIVALENCE_DIFF_MAX_BUFFER = 64 * 1024 * 1024;

function normalizeLandingCommits(value: any) {
  const list = Array.isArray(value) ? value : value == null || value === '' ? [] : [value];
  return Array.from(new Set(list.map((entry: any) => String(entry || '').trim()).filter(Boolean)));
}

function candidateCommitList(submission: any) {
  const candidate = String(submission.commit || '').toLowerCase();
  return (Array.isArray(submission.commits) && submission.commits.length ? submission.commits : [candidate])
    .map((commit: any) => String(commit).toLowerCase());
}

function equivalenceDiff(repo: string, args: string[]) {
  return execFileSync('git', ['diff', '--no-ext-diff', '--no-color', '--binary', '--full-index', ...args], {
    cwd: repo,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: EQUIVALENCE_DIFF_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// Unlike patchIdForDiff (`--stable`, whitespace-blind), equivalence is verbatim: a landing that
// differs from the candidate only in whitespace is a different change, not the same one.
function verbatimPatchId(repo: string, from: string, to: string) {
  const patch = equivalenceDiff(repo, ['--unified=0', from, to]);
  if (!patch.trim()) return null;
  const result = spawnSync('git', ['patch-id', '--verbatim'], {
    cwd: repo,
    encoding: 'utf8',
    input: patch,
    windowsHide: true,
    maxBuffer: EQUIVALENCE_DIFF_MAX_BUFFER,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (result?.status !== 0) throw new Error(String(result?.stderr || result?.error?.message || 'could not calculate patch identity'));
  const patchId = String(result.stdout || '').trim().split(/\s+/)[0] || '';
  return /^[0-9a-f]{40}$/i.test(patchId) ? patchId.toLowerCase() : null;
}

function commitVerbatimPatchId(repo: string, commit: string) {
  return verbatimPatchId(repo, `${commit}^`, commit);
}

function landedCommitsTouching(repo: string, from: string, head: string, paths: string[], max = 0) {
  const args = ['rev-list', '--no-merges', ...(max > 0 ? [`--max-count=${max}`] : []), `${from}..${head}`, '--', ...paths];
  return integrationGit(repo, args).split(/\r?\n/).filter(Boolean).map((commit: string) => commit.toLowerCase());
}

// Commits on the landed head since the candidate's fork point that touch its paths: the evidence a
// refusal cites so grooming tries the equivalence routes before abandoning a landed candidate.
function landedPathHistory(repo: string, submission: any, landedHead: string) {
  try {
    const candidate = resolveCommitOrNull(repo, String(submission.commit || ''));
    const paths = changedIntegrationPaths(repo, submission);
    if (!candidate || !paths.length) return [];
    const base = integrationGit(repo, ['merge-base', candidate, landedHead]);
    return landedCommitsTouching(repo, base, landedHead, paths, 5);
  } catch (_) {
    return [];
  }
}

function equivalentDeliveryHint(landed: string[], where: string) {
  if (!landed.length) {
    return ` No commit on ${where} since the candidate's fork point touches its changed paths, so nothing shows this work landed; abandon the submission only once that is confirmed.`;
  }
  return ` Commits ${landed.join(', ')} on ${where} touch the candidate's changed paths. If the work landed there by rebase, cherry-pick, or fold, name the commits carrying it as landingCommits: the board accepts them when every candidate patch is on the target (patch_equivalent, found without naming) or the candidate's diff reverse-applies on the newest named commit and not on the oldest one's parent (landed_diff_equivalent). When neither proves it, deliveryMethod "attested" with those landingCommits and a reason records an attested, not verified, delivery. Abandon the submission only when the work never landed.`;
}

// integrate does not take the equivalence routes, so its refusal points at the closure that does
// rather than offering parameters integrate would refuse.
function groomCloseEquivalenceHint(landed: string[], where: string) {
  if (!landed.length) return '';
  return ` Commits ${landed.join(', ')} on ${where} touch the candidate's changed paths. If its work already landed there by rebase, cherry-pick, or fold, integrate cannot prove that; close the ticket with groomClose, which accepts proven-equivalent landings through landingCommits, or deliveryMethod "attested" as the last resort.`;
}

function newestLandingCommit(repo: string, landing: string[]) {
  return landing.find((commit: string) => landing.every((other: string) => other === commit || isAncestorCommit(repo, other, commit))) || null;
}

function oldestLandingCommit(repo: string, landing: string[]) {
  return landing.find((commit: string) => landing.every((other: string) => other === commit || isAncestorCommit(repo, commit, other))) || null;
}

// Every candidate commit's verbatim patch is on the landed head's history since the fork point.
function patchEquivalentLanding(repo: string, submission: any, candidate: string, landedHead: string, paths: string[]) {
  let base: string;
  try {
    base = integrationGit(repo, ['merge-base', candidate, landedHead]);
  } catch (error: any) {
    if (error?.status === 1) return null;
    throw error;
  }
  const byPatch = new Map<string, string>();
  for (const commit of landedCommitsTouching(repo, base, landedHead, paths)) {
    const patchId = commitVerbatimPatchId(repo, commit);
    if (patchId && !byPatch.has(patchId)) byPatch.set(patchId, commit);
  }
  const matches: any[] = [];
  for (const commit of candidateCommitList(submission)) {
    const patchId = commitVerbatimPatchId(repo, commit);
    if (!patchId) continue;
    const landed = byPatch.get(patchId);
    if (!landed) return null;
    matches.push({ candidate: commit, landed });
  }
  return matches.length ? matches : null;
}

// An exact revert of a landing commit later on the landed head undoes the delivery it proves.
function revertedLanding(repo: string, landing: string[], landedHead: string, paths: string[]) {
  for (const commit of landing) {
    const reversePatchId = verbatimPatchId(repo, commit, `${commit}^`);
    if (!reversePatchId) continue;
    const revert = landedCommitsTouching(repo, commit, landedHead, paths)
      .find((later: string) => commitVerbatimPatchId(repo, later) === reversePatchId);
    if (revert) return { landing: commit, revert };
  }
  return null;
}

function reverseAppliesAt(repo: string, commit: string, patch: string) {
  const indexPath = path.resolve(repo, integrationGit(repo, ['rev-parse', '--git-path', `sidequest-landed-diff-${crypto.randomBytes(6).toString('hex')}.index`]));
  const env = { ...process.env, GIT_INDEX_FILE: indexPath };
  try {
    execFileSync('git', ['read-tree', commit], { cwd: repo, env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const result = spawnSync('git', ['apply', '--cached', '--check', '--reverse', '-'], {
      cwd: repo,
      env,
      encoding: 'utf8',
      input: patch,
      windowsHide: true,
      maxBuffer: EQUIVALENCE_DIFF_MAX_BUFFER,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return result?.status === 0;
  } finally {
    try { fs.rmSync(indexPath, { force: true }); } catch (_) { /* best effort */ }
  }
}

function newestFirstLandingCommits(repo: string, landing: string[]) {
  return landing.slice().sort((left: string, right: string) => {
    if (left === right) return 0;
    if (isAncestorCommit(repo, left, right)) return 1;
    if (isAncestorCommit(repo, right, left)) return -1;
    return 0;
  });
}

// The candidate's own diff is present in the named landing: it reverse-applies on the tree of one
// named landing commit (newest first, so a fold carries it whole and a later edit of other lines
// still does), and does not on the oldest one's parent, so the work arrived with those commits.
function landedDiffEquivalent(repo: string, submission: any, candidate: string, landing: string[], paths: string[]) {
  const oldest = oldestLandingCommit(repo, landing);
  if (!oldest) return null;
  const base = resolveCommitOrNull(repo, String(submission.base || '')) || resolveCommitOrNull(repo, `${candidateCommitList(submission)[0]}^`);
  if (!base) return null;
  const oldestParent = resolveCommitOrNull(repo, `${oldest}^`);
  const ordered = newestFirstLandingCommits(repo, landing);
  for (const context of [3, 1]) {
    const patch = equivalenceDiff(repo, [`--unified=${context}`, base, candidate, '--', ...paths]);
    if (!patch.trim()) return null;
    const carrier = ordered.find((commit: string) => reverseAppliesAt(repo, commit, patch));
    if (!carrier) continue;
    if (oldestParent && reverseAppliesAt(repo, oldestParent, patch)) return null;
    return { landingCommit: carrier, context };
  }
  return null;
}

function equivalentLandedDelivery(repo: string, ticket: any, opts: any) {
  const submission = ticket.submission;
  const refusal = (reason: string, message: string, extra: any = {}) => ({ refusal: { ok: false, reason, ...extra, message: `${ticket.ref} reconciliation refused: ${message}` } });
  const candidate = resolveCommitOrNull(repo, String(submission.commit || ''));
  const paths = changedIntegrationPaths(repo, submission);
  if (!candidate || !paths.length) return opts.attested ? refusal('delivery_content_missing', 'the pinned candidate has no changed paths to attest.') : { ok: false };
  const named: string[] = [];
  for (const requested of opts.landingCommits) {
    if (!SUBMISSION_COMMIT_RE.test(requested)) return refusal('landing_commit_invalid', `landingCommits entry ${JSON.stringify(requested)} is not a commit hash.`);
    const resolved = resolveCommitOrNull(repo, requested);
    if (!resolved) return refusal('landing_commit_unknown', `landing commit ${requested} does not exist in ${repo}.`);
    named.push(resolved);
  }
  // Only commits the orchestrator names open the fold, later-edit, and attested routes: a reachable
  // deliveryCommit alone keeps the exact and forge-squash contract (SQ-383), so a squash that also
  // carries unsubmitted paths or rewritten lines is never accepted as a delivery by implication.
  const landing = named.length ? Array.from(new Set([...named, ...(opts.reachable ? [opts.deliveryCommit] : [])])) : [];
  if (opts.attested && !landing.length) {
    return refusal('landing_commits_required', 'an attested delivery must name the landing commits on the target that carry this work as landingCommits.');
  }
  const unreachable = landing.filter((commit: string) => !isAncestorCommit(repo, commit, opts.landedHead));
  if (unreachable.length) {
    return refusal('landing_commit_not_reachable', `landing commit ${unreachable.join(', ')} is not reachable from ${opts.where}. Only commits on the target's landed history can carry a delivery; a commit present only on this machine is not a landing.`, { landingCommits: unreachable });
  }
  if (named.length || opts.attested) {
    const related = landing.filter((commit: string) => deliveredCommitPaths(repo, commit).some((file: string) => paths.includes(file)));
    if (!related.length) {
      return refusal('landing_commits_unrelated', `landing commits ${landing.join(', ')} touch none of the candidate's changed paths (${paths.join(', ')}), so they cannot carry this work.`, { landingCommits: landing });
    }
  }
  const revertRefusal = (reverted: any) => refusal('delivery_reverted', `landing commit ${reverted.landing} was reverted by ${reverted.revert} on ${opts.where}, so the work is no longer delivered there.`, { landingCommit: reverted.landing, revertCommit: reverted.revert });
  const patches = patchEquivalentLanding(repo, submission, candidate, opts.landedHead, paths);
  if (patches) {
    const landed = Array.from(new Set(patches.map((match: any) => match.landed)));
    const reverted = revertedLanding(repo, landed, opts.landedHead, paths);
    if (reverted) return revertRefusal(reverted);
    const newest = newestLandingCommit(repo, landed);
    return { ok: true, kind: 'patch-equivalent', evidence: 'patch_equivalent', landingCommit: newest || landed[0], verifyCommit: newest || opts.landedHead, landingCommits: landed, equivalentPatches: patches };
  }
  if (!landing.length) return { ok: false };
  const reverted = revertedLanding(repo, landing, opts.landedHead, paths);
  if (reverted) return revertRefusal(reverted);
  const diff = landedDiffEquivalent(repo, submission, candidate, landing, paths);
  if (diff) {
    return { ok: true, kind: 'landed-diff-equivalent', evidence: 'landed_diff_equivalent', landingCommit: diff.landingCommit, verifyCommit: diff.landingCommit, landingCommits: landing, diffContext: diff.context };
  }
  if (opts.attested) {
    const newest = newestLandingCommit(repo, landing);
    return { ok: true, kind: 'attested', evidence: 'attested', attested: true, landingCommit: newest || landing[0], verifyCommit: newest || opts.landedHead, landingCommits: landing };
  }
  return { ok: false };
}

function recordDeliveredSubmission(slug?: any, idOrRef?: any, opts?: any) {
  opts = opts || {};
  const preflight = validateIntegrationSubmission(slug, idOrRef, { deliveryInteractionCommit: opts.deliveryInteractionCommit });
  if (!preflight.ok) return preflight;
  const preflightTicket = preflight.ticket;
  if (opts.skipVerify === true) return { ok: false, reason: 'delivery_verify_required', ticket: preflightTicket, message: `${preflightTicket.ref} reconciliation requires a passing merged-tree verification; skipVerify is not allowed.` };
  const ticket = preflightTicket;
  if (!submissionUsesGit(ticket)) return { ok: false, reason: 'git_delivery_required', ticket, message: `${ticket.ref} has no Git candidate to reconcile.` };
  const reason = String(opts.reason || '').trim();
  const requestedCommit = String(opts.deliveryCommit || '').trim();
  if (!reason) return { ok: false, reason: 'evidence_required', ticket, message: `${ticket.ref} reconciliation requires delivery evidence.` };
  if (!SUBMISSION_COMMIT_RE.test(requestedCommit)) return { ok: false, reason: 'delivery_commit_required', ticket, message: `${ticket.ref} reconciliation requires the delivery commit hash.` };
  let repo = String(readMeta(slug)?.path || '').trim();
  const target = opts.target;
  if (!repo || !target?.branch) return { ok: false, reason: 'integration_target_unavailable', ticket };
  try {
    let currentBranch = integrationGit(repo, ['branch', '--show-current']);
    if (currentBranch !== target.branch) {
      const worktreePath = integrationWorktreeForBranch(repo, target.branch);
      if (worktreePath) {
        repo = worktreePath;
        currentBranch = target.branch;
      }
    }
    const deliveryCommit = integrationGit(repo, ['rev-parse', '--verify', `${requestedCommit}^{commit}`]).toLowerCase();
    const resultingHead = integrationGit(repo, ['rev-parse', 'HEAD']).toLowerCase();
    // SQ-275: the check below is CHECKOUT STATE and rightly reads local refs. LANDEDNESS is a
    // different question: when the target delivers to a remote, only that remote's live
    // advertisement answers it (landed-authority.ts), and local reachability never contributes.
    // `landedHead` is the head every landedness computation below measures against.
    const landedRemote = landedRemoteFromTarget(target);
    const checkoutCarriesTarget = currentBranch === target.branch || targetBranchMergedIntoHead(repo, target.branch, deliveryCommit, resultingHead);
    const checkoutRefusal = { ok: false, reason: 'branch_not_checked_out', ticket, message: `${target.branch} must be checked out before recording an external delivery; currently on ${currentBranch || 'detached HEAD'}.` };
    // SQ-383 (SQ-366 Case B): on a local-mode board the checkout IS the integration line, so it
    // must carry the target. On a remote-mode board the remote decides landedness and the delivery
    // is verified in a scratch worktree, so the checkout matters only when the working tree is the
    // evidence; that case is refused further down, once no landed commit was found instead.
    if (!checkoutCarriesTarget && !landedRemote) return checkoutRefusal;
    let reachable = true;
    let landedHead = resultingHead;
    let landedTip: string | null = null;
    let deliveryRevision: any;
    if (landedRemote) {
      const proof = proveLandedOnRemote({ repo, remote: landedRemote.remote, branch: landedRemote.branch, commit: deliveryCommit });
      if (!proof.ok) {
        return {
          ok: false,
          reason: 'landed_remote_unavailable',
          ticket,
          remote: proof.remote,
          branch: proof.branch,
          message: landedRemoteUnavailableMessage(ticket.ref, proof.remote, proof.branch, proof.detail),
        };
      }
      if (!proof.tip) {
        return {
          ok: false,
          reason: 'delivery_not_reachable',
          ticket,
          remote: proof.remote,
          branch: proof.branch,
          message: `${ticket.ref} reconciliation refused: remote ${proof.remote} advertises no refs/heads/${proof.branch}, so delivery commit ${deliveryCommit} cannot be on it. Landedness is decided only by the remote's live advertisement; there is no local fallback.`,
        };
      }
      reachable = proof.landed;
      landedTip = proof.tip;
      landedHead = proof.tip;
      // The source names exactly the remote ref that was just consulted (git:<remote>/<branch>).
      deliveryRevision = { source: proof.source, value: proof.tip, observedAt: proof.observedAt };
    } else {
      // Local-mode board: the integration line is a local branch with no remote, so the local
      // line is the authority and the source names that line, not a remote.
      deliveryRevision = { source: `git:${target.upstream || target.branch}`, value: resultingHead, observedAt: new Date().toISOString() };
      try {
        integrationGit(repo, ['merge-base', '--is-ancestor', deliveryCommit, resultingHead]);
      } catch (error: any) {
        if (error?.status === 1) reachable = false;
        else throw error;
      }
    }
    const requestedDeliveryMethod = String(opts.deliveryMethod || '').trim();
    // SQ-407: the equivalence routes belong to groomClose alone, which sets this when it closes a
    // ticket whose work already landed. integrate records the board's own delivery and keeps its
    // exact-content contract: naming an unreachable candidate there stays delivery_not_reachable
    // (SQ-2169) even when a later resolution commit carries the same patch.
    const equivalentLanding = opts.equivalentLanding === true;
    // `attested` is groomClose's last-resort route for work that landed on the target in a form the
    // board cannot prove equivalent; it is never a working-tree method, and integrate refuses it.
    const attestedDelivery = equivalentLanding && requestedDeliveryMethod === ATTESTED_DELIVERY_METHOD;
    const deliveryMethod = attestedDelivery ? null : workingTreeDeliveryMethod(opts.deliveryMethod);
    if (requestedDeliveryMethod && !deliveryMethod && !attestedDelivery) {
      return {
        ok: false,
        reason: 'invalid_delivery_method',
        ticket,
        message: `${ticket.ref} reconciliation refused: deliveryMethod must be reset, working-tree, ${equivalentLanding ? 'manual, or attested' : 'or manual'}.`,
      };
    }
    const requestedLandingCommits = normalizeLandingCommits(opts.landingCommits);
    if (requestedLandingCommits.length && !equivalentLanding) {
      return {
        ok: false,
        reason: 'landing_commits_unsupported',
        ticket,
        message: `${ticket.ref} reconciliation refused: landingCommits are accepted only by groomClose, which closes a ticket whose work already landed; integrate proves its delivery commit exactly.`,
      };
    }
    const landingCommits = equivalentLanding ? requestedLandingCommits : [];
    const landedWhere = landedRemote ? `${landedRemote.remote}/${landedRemote.branch}` : target.branch;
    const equivalenceHint = () => {
      const landed = landedPathHistory(repo, ticket.submission, landedHead);
      return equivalentLanding ? equivalentDeliveryHint(landed, landedWhere) : groomCloseEquivalenceHint(landed, landedWhere);
    };
    const workingTreeDelivery = deliveryMethod !== null && !reachable;
    // SQ-407: the pinned candidate itself, unreachable because its work landed by rebase,
    // cherry-pick, or fold, is reconciled only through the equivalence routes below, which measure
    // the target's landed history and never accept a commit that is not on it.
    const equivalenceOnly = equivalentLanding && !reachable && !workingTreeDelivery
      && (deliveryCommit === resolveCommitOrNull(repo, String(ticket.submission.commit || '')) || pinnedCandidateMatches(repo, ticket, deliveryCommit));
    const notReachableRefusal = () => {
      const where = landedRemote
        ? `the live ${landedRemote.remote}/${landedRemote.branch} tip ${landedTip} that remote ${landedRemote.remote} advertised just now. Landedness is decided only by that advertisement; local refs, the checkout, and other local branches are not consulted, so a commit present only on this machine is refused`
        : target.branch;
      return {
        ok: false,
        reason: 'delivery_not_reachable',
        ticket,
        ...(landedRemote ? { remote: landedRemote.remote, branch: landedRemote.branch, remoteTip: landedTip } : {}),
        message: `${ticket.ref} reconciliation refused: delivery commit ${deliveryCommit} is not reachable from ${where}. Record a reset, working-tree, or manual delivery with this pinned candidate and deliveryMethod; its content must be present in the integration working tree, or have landed on the target's first-parent history, exactly or as a clean forge squash of the candidate onto that commit's parent.${equivalenceHint()}`,
      };
    };
    if (!reachable && !workingTreeDelivery && !equivalenceOnly) return notReachableRefusal();
    if (workingTreeDelivery && !pinnedCandidateMatches(repo, ticket, deliveryCommit)) {
      return {
        ok: false,
        reason: 'delivery_not_pinned',
        ticket,
        message: `${ticket.ref} reconciliation refused: non-reachable delivery must name its immutable ${submissionGitRef(ticket)} candidate, not ${deliveryCommit}.`,
      };
    }
    // A checkout that does not carry the target cannot be the evidence (SQ-383); its tree is
    // skipped and only the target's own history can prove the delivery.
    const workingTreeContent = (commit: string, extraPaths: string[] = []) => (checkoutCarriesTarget
      ? workingTreeContainsSubmittedContent(repo, ticket.submission, commit, extraPaths)
      : { ok: false, missing: Array.from(new Set([...changedIntegrationPaths(repo, ticket.submission), ...extraPaths])) });
    let content: any = equivalenceOnly
      ? { ok: false, missing: changedIntegrationPaths(repo, ticket.submission) }
      : workingTreeDelivery && !reachable
        ? workingTreeContent(deliveryCommit)
        : deliveryContainsSubmittedContent(repo, ticket.submission, deliveryCommit);
    let descendant: any = null;
    let landingCommit: string | null = null;
    let forgeSquash: any = null;
    let equivalent: any = null;
    if (!content.ok && workingTreeDelivery) {
      landingCommit = landedCommitWithContent(repo, ticket.submission, deliveryCommit, landedHead);
      if (landingCommit) content = { ok: true, evidence: 'landed_candidate_content' };
    }
    // SQ-383: the forge squash of a candidate whose shared file the target edited concurrently.
    if (!content.ok && !equivalenceOnly) {
      // A named delivery commit is the squash; the content it must carry is the pinned candidate's.
      const pinnedCandidate = workingTreeDelivery ? deliveryCommit : resolveCommitOrNull(repo, String(ticket.submission.commit || ''));
      forgeSquash = !pinnedCandidate
        ? null
        : workingTreeDelivery
          ? forgeSquashOnHistory(repo, ticket.submission, pinnedCandidate, landedHead)
          : forgeSquashDelivery(repo, ticket.submission, pinnedCandidate, deliveryCommit, landedHead);
      if (forgeSquash) {
        if (workingTreeDelivery) landingCommit = forgeSquash.landingCommit;
        content = { ok: true, evidence: 'forge_squash_merge' };
      }
    }
    // SQ-407: work that landed on the target by rebase, cherry-pick, fold, or with later edits.
    // Every candidate patch on the landed history (patch_equivalent), the candidate's diff present
    // in named landing commits (landed_diff_equivalent), or, last, an orchestrator attestation over
    // named landing commits that touch the candidate's paths. Each landing must be on landedHead.
    // Only a groomClose closure (equivalentLanding) reaches these routes; integrate stays exact.
    // SQ-453: that includes a manual (working-tree) groomClose, which by the delivery_not_pinned
    // guard above always names the ticket's own pinned candidate. When neither the mutable checkout
    // nor any landed commit holds its exact content (a fold with another ticket's work, or a
    // regenerated derived file), the landed history is still the proof; the candidate's own tree
    // never is, since it trivially matches itself whether or not the work ever landed.
    const equivalenceApplies = equivalentLanding && !String(opts.deliveryInteractionCommit || '').trim();
    if (!content.ok && equivalenceApplies) {
      const landed: any = equivalentLandedDelivery(repo, ticket, {
        landingCommits,
        reachable,
        deliveryCommit,
        landedHead,
        where: landedWhere,
        attested: attestedDelivery,
      });
      if (landed.refusal) return Object.assign({ ticket }, landed.refusal);
      if (landed.ok) {
        equivalent = landed;
        landingCommit = landed.verifyCommit;
        content = { ok: true, evidence: landed.evidence };
      }
    }
    // Named landing commits that prove nothing get their own refusal before the generic one.
    if (!content.ok && equivalenceApplies && (landingCommits.length || attestedDelivery)) {
      return {
        ok: false,
        reason: 'landed_equivalence_unproven',
        ticket,
        landingCommits,
        message: `${ticket.ref} reconciliation refused: neither ${deliveryCommit} nor landing commits ${landingCommits.join(', ') || '(none)'} prove the candidate's content on ${landedWhere}; its patches are not all on the landed history and its diff is not present in the named landing commits. Name the commits that carried the work, or record deliveryMethod "attested" with them when the work landed in a form the board cannot prove.`,
      };
    }
    if (!content.ok && equivalenceOnly) return notReachableRefusal();
    if (!content.ok) {
      const candidate = String(ticket.submission.commit || '').toLowerCase();
      const reviewed: any = reviewedCandidateDescendant(repo, ticket, opts.deliveryInteractionCommit);
      if (!reviewed.applicable && workingTreeDelivery && !checkoutCarriesTarget) return checkoutRefusal;
      if (!reviewed.applicable) {
        const requested = String(opts.deliveryInteractionCommit || '').trim();
        const hint = requested
          ? ` deliveryInteractionCommit ${reviewed.interactionCommit || requested} is not a descendant of pinned candidate ${candidate}, so it cannot stand in for the candidate content; name the reviewed commit made on top of ${candidate}.`
          : ` If the delivery carries a reviewed fix committed on top of the pinned candidate (for example a squash of candidate plus review fix), name that reviewed descendant of ${candidate} as deliveryInteractionCommit; it may change submitted paths only, and the delivery is then checked against its content.${workingTreeDelivery && !equivalenceApplies ? '' : equivalenceHint()}`;
        // SQ-453: a working-tree delivery names the pinned candidate itself, which always holds its
        // own content; what is missing is that content in the checkout and on the target's history.
        const missingWhere = workingTreeDelivery
          ? `neither the integration working tree nor any commit on ${landedWhere} holds pinned candidate ${deliveryCommit}'s content`
          : `${deliveryCommit} does not preserve the submitted candidate content`;
        return {
          ok: false,
          reason: 'delivery_content_missing',
          ticket,
          missingCommits: content.missing,
          message: `${ticket.ref} reconciliation refused: ${missingWhere} for ${content.missing.join(', ')}.${hint}`,
        };
      }
      if (!reviewed.ok) {
        const { applicable: _applicable, ...refusal } = reviewed;
        return Object.assign({ ticket }, refusal);
      }
      descendant = reviewed.interaction;
      content = workingTreeDelivery
        ? workingTreeContent(descendant.commit, descendant.paths)
        : deliveryContainsReviewedDescendant(repo, ticket.submission, descendant.commit, deliveryCommit);
      if (!content.ok && workingTreeDelivery) {
        landingCommit = landedCommitWithContent(repo, ticket.submission, descendant.commit, landedHead, descendant.paths);
        if (landingCommit) content = { ok: true, evidence: 'landed_candidate_content' };
      }
      if (!content.ok && workingTreeDelivery && !checkoutCarriesTarget) return checkoutRefusal;
      if (!content.ok) {
        return {
          ok: false,
          reason: 'delivery_content_missing',
          ticket,
          missingCommits: content.missing,
          message: `${ticket.ref} reconciliation refused: ${workingTreeDelivery ? 'the integration working tree' : deliveryCommit} does not preserve the content of reviewed descendant ${descendant.commit} of pinned candidate ${candidate} for ${content.missing.join(', ')}.`,
        };
      }
    }
    // SQ-407: an equivalence landing already measured the landed history itself; later target
    // edits of the candidate's lines are what the landed-diff route is for, not an interaction.
    const interaction = workingTreeDelivery || descendant || equivalent
      ? { ok: true, interaction: null }
      : reviewedMergedTreeInteraction(repo, ticket, deliveryCommit, landedHead, opts.deliveryInteractionCommit);
    if (!interaction.ok) return Object.assign({ ticket }, interaction);
    // SQ-275: a delivery proven from the working tree names the checkout as its source, never the
    // upstream (which was consulted and did not carry the commit). SQ-383: one proven from a
    // landed commit on the target's history keeps the remote source that history was read from.
    const contentFromWorkingTree = workingTreeDelivery && !landingCommit;
    if (contentFromWorkingTree && landedRemote) {
      deliveryRevision = { source: `git-checkout:${target.branch}`, value: resultingHead, observedAt: deliveryRevision.observedAt };
    }
    // SQ-275: a working-tree delivery is verified where its content lives; every other delivery is
    // verified in a detached scratch worktree at the commit carrying it (SQ-383: the landing commit
    // for a candidate found on the target's history), never in the user's checkout.
    const verify = contentFromWorkingTree
      ? verifyDeliveredSubmission(slug, ticket)
      : verifyInScratchWorktree(slug, repo, landingCommit || deliveryCommit, (cwd: string) => verifyDeliveredSubmission(slug, ticket, { cwd }));
    if (verify?.provisioningProblem) {
      return {
        ok: false,
        reason: 'recorded_delivery_environment_problem',
        ticket,
        message: `${ticket.ref} merged-tree verification for recorded delivery ${deliveryCommit} ${verify.provisioningProblem} No verifier ran, nothing was recorded, and the delivery was not judged; fix board_config worktreeDependencyPaths or worktreeSetup and retry.`,
      };
    }
    if (!verificationAccepted(verify)) {
      return integrationFailure(slug, ticket, {
        reason: `${verificationOutcome(verify)}_recorded_delivery`,
        verify,
        message: `${ticket.ref} merged-tree verification returned ${verify.status} for recorded delivery ${deliveryCommit}: ${verify.command || `verification ${verify.status}`}. Log: ${verify.logPath || 'not created'}.${verificationRepinHint(ticket, verify)}`,
      });
    }
    const deliveredFiles = equivalent
      ? Array.from(new Set(equivalent.landingCommits.flatMap((commit: string) => deliveredCommitPaths(repo, commit))))
      : landingCommit
      ? Array.from(new Set([...deliveredCommitPaths(repo, landingCommit), ...(descendant ? descendant.paths : [])]))
      : workingTreeDelivery
      ? workingTreeDeliveryPaths(repo)
      : interaction.interaction || descendant
        ? Array.from(new Set([...deliveredCommitPaths(repo, deliveryCommit), ...(interaction.interaction || descendant).paths]))
        : deliveredCommitPaths(repo, deliveryCommit);
    const deliveryIdentity = {
      kind: equivalent
        ? equivalent.kind
        : descendant
        ? 'reviewed-candidate-descendant'
        : interaction.interaction ? 'reviewed-merged-tree-interaction' : forgeSquash ? 'forge-squash' : landingCommit ? 'landed-candidate-content' : workingTreeDelivery ? 'pinned-working-tree' : 'reachable-commit',
      pinnedRef: submissionGitRef(ticket),
      candidate: ticket.submission.commit,
      sourceRevision: deliveryRevision,
      ...(interaction.interaction ? { sourceCommit: deliveryCommit, interaction: interaction.interaction } : {}),
      ...(descendant ? { sourceCommit: deliveryCommit, interaction: descendant } : {}),
      ...(workingTreeDelivery ? { method: deliveryMethod } : {}),
      ...(landingCommit ? { landingCommit } : {}),
      ...(forgeSquash ? { forgeSquash } : {}),
      ...(equivalent ? {
        evidence: equivalent.evidence,
        landingCommits: equivalent.landingCommits,
        ...(equivalent.equivalentPatches ? { equivalentPatches: equivalent.equivalentPatches } : {}),
        ...(equivalent.diffContext ? { diffContext: equivalent.diffContext } : {}),
        ...(equivalent.attested ? { method: ATTESTED_DELIVERY_METHOD, attestation: reason } : {}),
      } : {}),
    };
    // SQ-407: an attested delivery is the orchestrator's word that the work landed, backed by
    // reachable landing commits and a passing merged-tree verification but not by a content
    // proof, so it is recorded as attested and never as verified (or as abandoned).
    const attestedOutcome = Boolean(equivalent?.attested);
    // SQ-383: a checkout that does not carry the target played no part in this delivery, so the
    // recorded head is the live target tip the delivery was proven against, not that checkout.
    const recordedHead = checkoutCarriesTarget ? resultingHead : landedHead;
    const recorded = updateSubmissionIntegration(slug, ticket.id, {
      mode: interaction.interaction || (descendant && (!workingTreeDelivery || landingCommit)) ? 'recorded-reviewed-interaction' : workingTreeDelivery && !landingCommit ? 'recorded-working-tree' : 'recorded',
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
      contentEvidence: descendant
        ? `${content.evidence}:reviewed_candidate_descendant`
        : interaction.interaction ? `${content.evidence}:reviewed_merged_tree_interaction` : content.evidence,
      ...(equivalent ? { landingCommits: equivalent.landingCommits } : {}),
      outcome: attestedOutcome ? ATTESTED_DELIVERY_METHOD : 'verified',
      recordedAt: new Date().toISOString(),
      deliveredAt: new Date().toISOString(),
      ...(attestedOutcome ? { attestedAt: new Date().toISOString(), attestation: reason, verifiedAt: undefined } : { verifiedAt: new Date().toISOString() }),
    }, { wave: reconciledDeliveryWave(slug, ticket, deliveryRevision, verify) });
    return recorded.ok ? { ok: true, ticket: recorded.ticket, integration: recorded.ticket.submission.integration } : recorded;
  } catch (error: any) {
    return { ok: false, reason: 'delivery_evidence_unavailable', ticket, message: `${ticket.ref} reconciliation refused because delivery evidence could not be inspected: ${integrationGitError(error)}` };
  }
}

// SQ-383: a target resolved by falling back from a frozen dispatch target whose ref is gone (see
// config.resolveFrozenIntegrationTarget) records which target it replaced and why; a target that
// could not be resolved at all (abandonment only) records why no reachability was measured.
function frozenTargetEvidence(target: any) {
  return {
    ...(target?.frozenTarget ? { frozenTarget: target.frozenTarget, targetFallback: target.fallback } : {}),
    ...(target?.unavailable ? { targetUnavailable: target.unavailable } : {}),
  };
}

// SQ-383 (SQ-366 side defect): whether `commit` is on the integration target, measured where the
// target lives. A remote-mode target is answered only by the remote's live advertisement (SQ-275).
// SQ-400: when that remote cannot be reached the answer is `unavailable`, never the last-fetched
// remote-tracking ref, which can still hold a candidate the remote has since lost and would record
// undelivered work as delivered. A local-mode target is its local branch. `head` is null when no
// such ref exists.
type CandidateLanded =
  | { unavailable: false; landed: boolean; head: string | null; source: string; observedAt: string }
  | { unavailable: true; remote: string; branch: string; detail: string };

function candidateLandedOnTarget(repo: string, target: any, commit: string): CandidateLanded {
  const landedRemote = landedRemoteFromTarget(target);
  if (landedRemote) {
    const proof = proveLandedOnRemote({ repo, remote: landedRemote.remote, branch: landedRemote.branch, commit });
    if (!proof.ok) return { unavailable: true, remote: proof.remote, branch: proof.branch, detail: proof.detail };
    return { unavailable: false, landed: proof.landed, head: proof.tip, source: proof.source, observedAt: proof.observedAt };
  }
  const head = resolveCommitOrNull(repo, `refs/heads/${target.branch}`);
  const source = `git:${target.upstream || target.branch}`;
  const observedAt = new Date().toISOString();
  if (!head) return { unavailable: false, landed: false, head: null, source, observedAt };
  return { unavailable: false, landed: isAncestorCommit(repo, commit, head), head: head.toLowerCase(), source, observedAt };
}

function abandonRemoteUnavailableMessage(ref: string, remote: string, branch: string, detail: string): string {
  return `${ref} abandonment refused: remote ${remote} could not be contacted to read the live refs/heads/${branch} tip (${detail}), so whether the candidate landed is unknown. Landedness is decided only by the remote's live advertisement; there is no local fallback, so refs/remotes/${remote}/${branch}, the checkout's HEAD, and local branches are never consulted, and nothing was recorded. Restore network access to ${remote} and abandon the submission again.`;
}

function recordAlreadyLandedSubmission(slug: any, found: any, target: any, candidate: string, reason: string, repo: string, landed?: any) {
  const resultingHead = landed?.head || integrationGit(repo, ['rev-parse', `refs/heads/${target.branch}`]).toLowerCase();
  const now = new Date().toISOString();
  const deliveryRevision = {
    source: landed?.source || `git:${target.upstream || target.branch}`,
    value: resultingHead,
    observedAt: landed?.observedAt || now,
  };
  return withTicketLock(slug, found.id, () => {
    const ticket = getTicket(slug, found.id);
    if (!ticket?.submission || !pendingSubmission(ticket)) return { ok: false, reason: 'submission_required', ticket };
    if (String(ticket.submission.commit || '').trim().toLowerCase() !== candidate) {
      return { ok: false, reason: 'submission_changed', ticket, message: `${ticket.ref} changed candidates while landed delivery evidence was being recorded.` };
    }
    const changedPaths = changedIntegrationPaths(repo, ticket.submission);
    ticket.submission.integration = Object.assign({}, ticket.submission.integration || {}, {
      mode: 'already-landed',
      outcome: 'delivered',
      pinnedRef: submissionGitRef(ticket),
      pinnedCommit: candidate,
      deliveryCommit: candidate,
      resultingHead,
      contentCommit: candidate,
      deliveryRevision,
      deliveryIdentity: {
        kind: 'already-landed-candidate',
        pinnedRef: submissionGitRef(ticket),
        candidate,
        sourceRevision: deliveryRevision,
      },
      targetBranch: target.branch,
      targetUpstream: target.upstream,
      ...frozenTargetEvidence(target),
      changedPaths,
      deliveredFiles: changedPaths,
      evidence: reason,
      contentEvidence: 'candidate_ancestor',
      recordedAt: now,
      deliveredAt: now,
    });
    ticket.submission.integratedAt = now;
    ticket.updatedAt = now;
    putTicket(slug, ticket);
    queueEventNotification(slug, ticket, 'status', 'integration');
    return { ok: true, ticket, integration: ticket.submission.integration };
  });
}

// Abandonment is legal only while the candidate is absent from the integration branch. A reachable
// candidate is already delivered, so the same closure call records that landed fact instead of
// redirecting into the assembled-wave gate used to decide whether an unlanded candidate may ship.
// This keeps abandonment from writing off shipped work without making historical delivery depend on
// a gate that can no longer change what reached the branch.
function recordAbandonedSubmission(slug?: any, idOrRef?: any, opts?: any) {
  opts = opts || {};
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  const reason = String(opts.reason || '').trim();
  if (!reason) return { ok: false, reason: 'evidence_required', ticket: found, message: `${found.ref} abandonment requires evidence that the candidate never landed.` };
  if (!pendingSubmission(found)) return { ok: false, reason: 'submission_required', ticket: found, message: `${found.ref} has no pending submission to abandon.` };
  const target = opts.target;
  const repo = String(readMeta(slug)?.path || '').trim();
  if (!repo || !target?.branch) return { ok: false, reason: 'integration_target_unavailable', ticket: found };
  const candidate = String(found.submission?.commit || '').trim();
  let candidateState = 'unresolvable';
  let candidateStateSource: string | null = null;
  let landedCandidate: string | null = null;
  let landed: any = null;
  let remoteUnavailable: { remote: string; branch: string; detail: string } | null = null;
  if (submissionUsesGit(found) && candidate) {
    let resolved: string | null = null;
    try {
      resolved = integrationGit(repo, ['rev-parse', '--verify', `${candidate}^{commit}`]).toLowerCase();
    } catch (_) {
      // A stored candidate whose object no longer resolves is dead by definition, and refusing
      // here would deadlock the exact case this path exists for. Record which of the two it was.
      candidateState = 'unresolvable';
    }
    if (resolved && target.unavailable) {
      // SQ-383: neither the frozen nor the board target resolves, so there is no line to measure
      // against. Abandonment does not depend on one; the record says reachability went unmeasured.
      candidateState = 'unmeasured';
    } else if (resolved) {
      try {
        // SQ-383 (SQ-366 side defect): measured where the target lives, not refs/heads/<branch>,
        // which a remote-mode board may never have fetched or may hold stale.
        const measured = candidateLandedOnTarget(repo, target, resolved);
        if (measured.unavailable) {
          remoteUnavailable = { remote: measured.remote, branch: measured.branch, detail: measured.detail };
        } else {
          landed = measured;
          candidateStateSource = measured.source;
          if (measured.landed && measured.head) landedCandidate = resolved;
          else candidateState = 'unreachable';
        }
      } catch (_) {
        candidateState = 'unresolvable';
      }
    }
  }
  // SQ-400: an unanswerable remote leaves landedness unknown. Recording either outcome would be a
  // guess (a stale tracking ref once turned an undelivered candidate into a delivery), so refuse
  // and write nothing, exactly as recordDeliveredSubmission does for the same proof.
  if (remoteUnavailable) {
    return {
      ok: false,
      reason: 'landed_remote_unavailable',
      ticket: found,
      remote: remoteUnavailable.remote,
      branch: remoteUnavailable.branch,
      message: abandonRemoteUnavailableMessage(found.ref, remoteUnavailable.remote, remoteUnavailable.branch, remoteUnavailable.detail),
    };
  }
  if (landedCandidate) {
    try {
      return recordAlreadyLandedSubmission(slug, found, target, landedCandidate, reason, repo, landed);
    } catch (error: any) {
      return { ok: false, reason: 'delivery_evidence_unavailable', ticket: found, message: `${found.ref} landed delivery evidence could not be recorded: ${integrationGitError(error)}` };
    }
  }
  const now = new Date().toISOString();
  return withTicketLock(slug, found.id, () => {
    const ticket = getTicket(slug, found.id);
    if (!ticket?.submission) return { ok: false, reason: 'submission_required', ticket };
    ticket.submission.integration = Object.assign({}, ticket.submission.integration || {}, {
      mode: 'abandoned',
      outcome: 'abandoned',
      pinnedRef: submissionGitRef(ticket),
      pinnedCommit: candidate || null,
      candidateState,
      ...(candidateStateSource ? { candidateStateSource } : {}),
      targetBranch: target.branch,
      targetUpstream: target.upstream,
      ...frozenTargetEvidence(target),
      evidence: reason,
      abandonedAt: now,
      completedAt: now,
    });
    // Stamping integratedAt is what actually retires the submission: pendingSubmission keys on it,
    // so without it the ticket closes while the board still counts it as awaiting integration.
    // Supersession closes the same way, and the truthful record of what happened is the abandoned
    // outcome above, not this timestamp.
    ticket.submission.integratedAt = now;
    ticket.updatedAt = now;
    putTicket(slug, ticket);
    queueEventNotification(slug, ticket, 'status', 'integration');
    return { ok: true, ticket, integration: ticket.submission.integration };
  });
}

function integrateSubmission(slug?: any, idOrRef?: any, opts?: any) {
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
  if (channel.mode === 'pr') return integrateSubmissionPr(slug, [ticket.ref], channel, opts);
  const project = readMeta(slug);
  const repo = project?.path;
  const target = opts.target;
  if (!repo || !target || !target.branch) return { ok: false, reason: 'integration_target_unavailable', ticket };
  let lock: string;
  try {
    lock = deliveryLockPath(repo);
  } catch (error: any) {
    return { ok: false, reason: 'integration_target_unavailable', ticket, message: integrationGitError(error) };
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

function exactAssembledWave(slug: string | undefined, refs: string | readonly string[] | undefined): ExactWaveAdmission {
  const participantRefs = Array.from(new Set((Array.isArray(refs) ? refs : [refs]).map((ref) => String(ref || '').trim()).filter(Boolean)));
  if (!participantRefs.length) return { ok: false, reason: 'wave_participants_required', message: 'Delivery requires one or more assembled participant refs.' };
  for (const ref of participantRefs) {
    const admission = validateIntegrationSubmission(slug, ref);
    if (!admission.ok) {
      return {
        ok: false,
        reason: String(admission.reason || 'submission_required'),
        ...(admission.message ? { message: admission.message } : {}),
      };
    }
  }
  const tickets: WaveTicket[] = participantRefs.map((ref): WaveTicket => getTicket(slug, ref));
  const wave = tickets[0]?.submission.wave;
  const expectedParticipants = Array.isArray(wave?.participants) ? wave.participants.slice().sort() : [];
  const requestedParticipants = participantRefs.slice().sort();
  if (!wave
    || wave.gate?.state !== 'gate_passed'
    || expectedParticipants.length !== requestedParticipants.length
    || expectedParticipants.some((ref: string, index: number) => ref !== requestedParticipants[index])
    || tickets.some((ticket) => ticket.submission.wave?.id !== wave.id || ticket.submission.wave?.gate?.state !== 'gate_passed')) {
    return {
      ok: false,
      reason: 'assembled_wave_gate_required',
      tickets,
      message: 'Delivery requires the exact participant set from one passing assembled wave.',
    };
  }
  return { ok: true, tickets, wave, participantRefs };
}

function integrateSubmissionWave(slug?: string, refs?: string | readonly string[], opts?: WaveDeliveryOptions) {
  opts = opts || {};
  const assembled = exactAssembledWave(slug, refs);
  if (!assembled.ok) return assembled;
  const firstTicket = assembled.tickets[0];
  if (!firstTicket) return { ok: false, reason: 'wave_participants_required', message: 'Delivery requires one or more assembled participant refs.' };
  if (assembled.tickets.length === 1) return integrateSubmission(slug, firstTicket.ref, opts);
  if (assembled.tickets.some((ticket) => !submissionUsesGit(ticket))) {
    if (assembled.tickets.some(submissionUsesGit)) {
      return { ok: false, reason: 'wave_project_kind_mismatch', tickets: assembled.tickets, message: 'A wave cannot deliver Git and non-Git candidates through one adapter.' };
    }
    const revision = sourceRevisionMetadata(opts.deliveryRevision);
    if (!revision) {
      return { ok: false, reason: 'wave_delivery_revision_required', tickets: assembled.tickets, message: `Wave ${assembled.wave.id} delivery requires the immutable resulting source revision.` };
    }
    const verification = opts.deliveryVerification;
    if (!verificationAccepted(verification)) {
      return { ok: false, reason: 'wave_delivery_verification_required', tickets: assembled.tickets, message: `Wave ${assembled.wave.id} delivery requires accepted immutable verification evidence for ${revision.source}:${revision.value}.` };
    }
    const delivered = recordSubmissionWaveDelivery(slug, assembled.participantRefs, revision, verification);
    if (!delivered.ok) return delivered;
    const deliveredAt = new Date().toISOString();
    const integrations = assembled.tickets.map((ticket) => updateSubmissionIntegration(slug, ticket.id, {
      mode: 'source-revision',
      outcome: 'verified',
      sourceRevision: revision,
      deliveredAt,
      verifiedAt: deliveredAt,
      deliveredFiles: ticket.submission.changedPaths || [],
      verify: verification,
    }));
    const failedIntegration = integrations.find((integration) => !integration.ok);
    if (failedIntegration) return failedIntegration;
    return {
      ok: true,
      tickets: integrations.map((integration) => integration.ticket),
      wave: delivered.delivery,
      integration: { mode: 'source-revision', sourceRevision: revision, verify: verification, participants: assembled.participantRefs },
    };
  }
  const channel = deliveryChannelFor(slug);
  if (channel.mode === 'pr') return integrateSubmissionPr(slug, assembled.participantRefs, channel, opts);
  const project = readMeta(slug);
  const target = opts.target;
  if (!project?.path || !target?.branch) return { ok: false, reason: 'integration_target_unavailable', tickets: assembled.tickets };
  const repo = resolveDeliveryCheckout(project.path, target.branch);
  let lock: string;
  try {
    lock = deliveryLockPath(repo);
  } catch (error: any) {
    return { ok: false, reason: 'integration_target_unavailable', tickets: assembled.tickets, message: integrationGitError(error) };
  }
  const lockLease = acquireLock(lock, { wait: false });
  if (!lockLease) return deliveryInProgress(assembled.tickets[0]);
  try {
    lockLease.refresh();
    const checkoutState = integrationTargetCheckoutState(repo);
    if (checkoutState.length) {
      return {
        ok: false,
        reason: 'integration_target_dirty',
        tickets: assembled.tickets,
        checkoutState,
        message: integrationTargetDirtyMessage(normalizeDeliveryMode(opts.mode), checkoutState),
      };
    }
    const mode = normalizeDeliveryMode(opts.mode);
    const currentBranch = integrationGit(repo, ['branch', '--show-current']);
    if (currentBranch !== target.branch) {
      return { ok: false, reason: 'branch_not_checked_out', tickets: assembled.tickets, message: `${target.branch} must be checked out before wave delivery; currently on ${currentBranch || 'detached HEAD'}.` };
    }
    const candidates: any[] = [];
    for (const ticket of assembled.tickets) {
      const submission = ticket.submission;
      const gitRef = storedSubmissionGitRef(ticket);
      const pinnedCommit = integrationGit(repo, ['rev-parse', '--verify', `${gitRef}^{commit}`]).toLowerCase();
      if (pinnedCommit !== String(submission.commit).toLowerCase()) {
        return { ok: false, reason: 'pinned_ref_mismatch', ticket, tickets: assembled.tickets, message: `${gitRef} points to ${pinnedCommit}, not submitted ${submission.commit}.` };
      }
      candidates.push({ ticket, submission, gitRef, pinnedCommit, changedPaths: changedIntegrationPaths(repo, submission) });
    }
    const before = integrationGit(repo, ['rev-parse', 'HEAD']);
    try {
      for (const candidate of candidates) {
        if (candidate.submission.noOp) continue;
        if (mode === 'merge') {
          integrationGit(repo, ['merge', '--no-ff', '--no-edit', candidate.pinnedCommit]);
          continue;
        }
        const commits = Array.isArray(candidate.submission.commits) && candidate.submission.commits.length ? candidate.submission.commits : [candidate.submission.commit];
        for (const commit of commits) integrationGit(repo, ['cherry-pick', ...(mode === 'apply' ? ['--no-commit'] : []), commit]);
      }
    } catch (error: any) {
      const conflictedPaths = unmergedIntegrationPaths(repo);
      const message = integrationConflictMessage(error, conflictedPaths);
      try {
        restoreCleanIntegrationCheckout(repo, before);
      } catch (rollbackError: any) {
        return { ok: false, reason: 'wave_delivery_rollback_failed', tickets: assembled.tickets, before, conflictedPaths, message: `${message} Rollback failed: ${integrationGitError(rollbackError)}` };
      }
      return { ok: false, reason: 'wave_delivery_failed', tickets: assembled.tickets, before, conflictedPaths, message };
    }
    const resultingHead = integrationGit(repo, ['rev-parse', 'HEAD']);
    // The merged-tree gate runs in the checkout that received the delivery.
    const verification = verifyDeliveredWave(slug, assembled.tickets, { ...opts, cwd: repo });
    if (!verificationAccepted(verification)) {
      try {
        restoreCleanIntegrationCheckout(repo, before);
      } catch (rollbackError: any) {
        return { ok: false, reason: `${verificationOutcome(verification)}_wave_delivery_rollback_failed`, tickets: assembled.tickets, before, verify: verification, message: `Wave ${assembled.wave.id} verification failed and rollback failed: ${integrationGitError(rollbackError)}` };
      }
      return { ok: false, reason: `${verificationOutcome(verification)}_wave_delivery`, tickets: assembled.tickets, before, verify: verification, message: withVerificationTimeoutGuidance(slug, `Wave ${assembled.wave.id} delivery verification returned ${verification.status}.`, verification) };
    }
    const delivered = recordSubmissionWaveDelivery(slug, assembled.participantRefs, { source: 'git', value: resultingHead, observedAt: new Date().toISOString() }, verification);
    if (!delivered.ok) return delivered;
    const deliveredAt = new Date().toISOString();
    const integrations = candidates.map((candidate) => updateSubmissionIntegration(slug, candidate.ticket.id, {
      mode,
      targetBranch: target.branch,
      targetUpstream: target.upstream,
      pinnedRef: candidate.gitRef,
      pinnedCommit: candidate.pinnedCommit,
      changedPaths: candidate.changedPaths,
      outcome: 'verified',
      deliveredAt,
      verifiedAt: deliveredAt,
      resultingHead,
      deliveredFiles: candidate.changedPaths,
      dirtyFiles: mode === 'apply' ? candidate.changedPaths : [],
      verify: verification,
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
        verify: verification,
      },
    };
  } catch (error: any) {
    return { ok: false, reason: 'wave_delivery_error', tickets: assembled.tickets, message: integrationGitError(error) };
  } finally {
    lockLease.refresh();
    releaseLock(lock, lockLease);
  }
}

// PR delivery (US-3 "Open"). With deliveryChannel mode "pr", integrate never
// moves the local checkout or the remote target branch. It builds the wave in
// a temporary worktree from <remote>/<target>, pushes sidequest/wave/<waveId>,
// opens one PR with auto-merge, and records awaiting-merge on every
// participant. CI on that PR is the wave gate, so no local full suite runs here
// and callers skip the publish lock. Tickets stay doing until the merge is
// reconciled.
let gitHubPrPort: GitHubPrPort | null = null;

// Test and embedding seam: replaces the gh-backed port and returns the previous
// one. Pass null to go back to the default gh port.
function setGitHubPrPort(port?: GitHubPrPort | null) {
  const previous = gitHubPrPort;
  gitHubPrPort = port || null;
  return previous;
}

type PrDeliveryChannel = { mode: string; remote?: string; target?: string; invalid?: string };

function deliveryChannelFor(slug: any): PrDeliveryChannel {
  try {
    return resolveDeliveryConfig(slug) || { mode: 'local' };
  } catch (error: any) {
    // A board that asked for PR delivery must never fall back to moving local main.
    let requested = false;
    try {
      requested = readMeta(slug)?.deliveryChannel?.mode === 'pr';
    } catch (_) {
      requested = false;
    }
    return { mode: requested ? 'pr' : 'local', invalid: error?.message || String(error) };
  }
}

function prDeliveryUnavailable(cause: string, extra: any = {}) {
  const text = String(cause || 'unknown failure').replace(/\s+/g, ' ').trim();
  return Object.assign({ ok: false, reason: 'pr_delivery_unavailable', cause: text, message: `PR delivery unavailable: ${text}` }, extra);
}

// PrDeliveryUnavailableError carries the gh cause; anything else reports its message.
function prPortFailureCause(error: any) {
  if (error instanceof PrDeliveryUnavailableError || typeof error?.cause === 'string') return String(error.cause);
  return String(error?.message || error || 'gh failed');
}

// Git against the delivery remote: never prompts for credentials, so a missing
// login fails fast into pr_delivery_unavailable instead of hanging.
function remoteGit(repo: string, args: string[]) {
  return runRecordedGit(repo, args, args, { ...process.env, GIT_TERMINAL_PROMPT: '0' }, INTEGRATION_GIT_TIMEOUT_MS);
}

// Integration failures the reconcile records against a wave's PR. The PR stays
// the wave's PR: a later integrate re-reads it (a re-run check can still merge
// it through auto-merge) instead of opening a second one.
const PR_RECONCILE_FAILURES = new Set(['wave_ci_failed', 'wave_pr_closed_unmerged']);
const PR_MERGED_STATE = 'merged';

// A PR belongs to the wave that opened it, and every recorded PR carries that
// wave's branch (validateWavePullRequest enforces it). A participant
// reassembled into a newer wave still carries the older wave's record, so a
// wave's PR is matched by branch, never by the participant's current wave id
// alone: an earlier wave's PR, closed unmerged or not, never binds a new wave (SQ-437).
function isWavesPr(pr: any, waveId: any) {
  const branch = waveBranchName(waveId);
  return typeof branch === 'string' && !!pr && pr.branch === branch;
}

// A pending submission whose recorded PR decides its delivery: awaiting merge,
// refused by the reconcile, or merged but not yet closed. Any of these binds
// only while the participant is still in the wave that opened the PR; a
// participant reassembled into a new wave delivers through that wave's own PR.
function holdsWavePr(ticket: any) {
  const integration = ticket?.submission?.integration;
  if (!pendingSubmission(ticket) || !integration?.pr) return false;
  if (!isWavesPr(integration.pr, ticket.submission.wave?.id)) return false;
  if (integration.outcome === AWAITING_MERGE_OUTCOME) return true;
  return integration.outcome === 'failed'
    ? PR_RECONCILE_FAILURES.has(integration.reason)
    : integration.mode === 'pr' && (integration.outcome === 'delivered' || integration.outcome === 'verified');
}

function awaitingMergeResult(slug: any, waveId: string, participants: string[], pr: any, message: string, extra: any = {}) {
  const current = participants.map((ref: string) => getTicket(slug, ref));
  return {
    ok: true,
    state: AWAITING_MERGE_OUTCOME,
    existing: true,
    waveId,
    participants,
    pr,
    tickets: current,
    ...(current.length === 1 ? { ticket: current[0] } : {}),
    ...extra,
    message,
  };
}

// The wave PR that the requested refs already hold, or null when none does.
// A subset of that wave is refused; the exact participant set is returned for
// reconcileWavePr, which asks GitHub what became of the PR.
function existingWavePr(slug: any, refs: string[]) {
  const tickets = refs.map((ref) => getTicket(slug, ref)).filter(Boolean);
  const holder = tickets.find(holdsWavePr);
  if (!holder) return null;
  const waveId = String(holder.submission.wave?.id || '');
  const pr = readWavePr(slug, waveId) || { ...holder.submission.integration.pr };
  const participants = waveRecordRefs(holder);
  if (!waveId || !sameRefs(participants, refs.slice().sort())) {
    return {
      ok: false,
      reason: 'assembled_wave_delivery_required',
      ticket: holder,
      tickets,
      waveId,
      pr,
      message: `${holder.ref} holds PR #${pr.number} (${pr.url}) for wave ${waveId}; integrate that wave's exact participant set (${participants.join(', ')}).`,
    };
  }
  return { ok: true, waveId, participants, pr, holder };
}

// Writes one integration patch onto every participant in one transaction.
function writeWaveIntegration(slug: any, participants: string[], patch: (integration: any, ticket: any) => any, wavePatch?: (wave: any) => void) {
  const now = new Date().toISOString();
  return transaction(() => {
    for (const ref of participants) {
      const ticket = getTicket(slug, ref);
      if (!pendingSubmission(ticket)) continue;
      ticket.submission.integration = patch(Object.assign({}, ticket.submission.integration || {}), ticket);
      if (wavePatch && ticket.submission.wave) wavePatch(ticket.submission.wave);
      ticket.updatedAt = now;
      putTicket(slug, ticket);
      queueEventNotification(slug, ticket, 'status', 'integration');
    }
    return participants.map((ref: string) => getTicket(slug, ref));
  });
}

const RECONCILE_CLEARED_FIELDS = ['reason', 'failingChecks', 'completedAt', 'message', 'verify'];

function withoutReconcileFailure(integration: any) {
  const next = Object.assign({}, integration);
  for (const key of RECONCILE_CLEARED_FIELDS) delete next[key];
  return next;
}

// Exit 0 means reachable. Any other exit (1, or 128 for an object the fetch did
// not bring) means the merge commit is not on the fetched target.
function commitReachableFrom(repo: string, commit: string, ref: string) {
  try {
    integrationGit(repo, ['merge-base', '--is-ancestor', commit, ref]);
    return true;
  } catch (_) {
    return false;
  }
}

const FULL_COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// US-3 "Reconcile": integrate on a wave that holds a PR asks GitHub what became
// of it. MERGED records the merge commit as the wave's delivery so the caller
// closes every participant through the normal integration close; OPEN with
// pending or passing checks is still awaiting merge; failing checks and a PR
// closed unmerged are refused and recorded. Nothing is pushed and no PR is opened.
async function reconcileWavePr(slug: any, requested: string[], channel: PrDeliveryChannel, opts: any) {
  const repo = String(readMeta(slug)?.path || '');
  const firstTicket = getTicket(slug, requested[0]);
  if (!repo) return { ok: false, reason: 'integration_target_unavailable', ticket: firstTicket };
  let lock: string;
  try {
    lock = deliveryLockPath(repo);
  } catch (error: any) {
    return { ok: false, reason: 'integration_target_unavailable', ticket: firstTicket, message: integrationGitError(error) };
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

// The reconcile itself. The caller holds the delivery lock for repo, so an
// integrate that adopts an interrupted PR open can reconcile it in the same hold.
async function reconcileWavePrLocked(slug: any, requested: string[], channel: PrDeliveryChannel, opts: any, repo: string, lockLease: any) {
    // Re-read under the lock: a concurrent integrate may have settled the wave.
    const found: any = existingWavePr(slug, requested);
    if (!found) {
      return { ok: false, reason: 'submission_required', ticket: getTicket(slug, requested[0]), message: `${requested.join(', ')} no longer hold a pending wave PR; a concurrent integrate already reconciled it.` };
    }
    if (!found.ok) return found;
    const { waveId, participants, pr } = found;
    const current = participants.map((ref: string) => getTicket(slug, ref));
    const scope: any = Object.assign({ waveId, participants, pr, ticket: current[0] }, current.length === 1 ? {} : { tickets: current });
    if (channel.invalid) return prDeliveryUnavailable(`the board deliveryChannel cannot be resolved: ${channel.invalid}`, scope);
    const remote = String(channel.remote || '');
    // The PR merges into the base it was opened against, even if the board target changed since.
    const target = String(pr.base || channel.target || '');
    if (!isSafeRefComponent(remote)) return prDeliveryUnavailable(`remote ${JSON.stringify(remote)} is not a safe remote name.`, scope);
    if (!isSafeBranchName(target)) return prDeliveryUnavailable(`target ${JSON.stringify(target)} is not a safe branch name.`, scope);

    const port: GitHubPrPort = opts.prPort || gitHubPrPort || createGhPrPort();
    let status: any;
    try {
      status = await port.viewPr({ cwd: repo, number: Number(pr.number) });
    } catch (error: any) {
      return prDeliveryUnavailable(`gh pr view failed for PR #${pr.number}: ${prPortFailureCause(error)}. Wave ${waveId} keeps its recorded PR state; nothing was recorded.`, scope);
    }
    lockLease.refresh();
    if (!status || Number(status.number) !== Number(pr.number)) {
      return prDeliveryUnavailable(`gh pr view for PR #${pr.number} returned ${status ? `PR #${status.number}` : 'no PR'}; nothing was recorded.`, scope);
    }
    const observedAt = new Date().toISOString();
    const failingChecks: string[] = Array.isArray(status.failingChecks) ? status.failingChecks.map((name: any) => String(name)).filter(Boolean) : [];
    const recordedMerge = current.some((ticket: any) => ticket.submission.integration?.mode === 'pr' && ticket.submission.integration?.outcome !== 'failed' && ticket.submission.integration?.outcome !== AWAITING_MERGE_OUTCOME);
    if (recordedMerge && status.state !== 'MERGED') {
      return prDeliveryUnavailable(`the board recorded the merge of PR #${pr.number}, but GitHub now reports it ${status.state}; nothing was recorded.`, scope);
    }

    if (status.state === 'MERGED') {
      return reconcileMergedWavePr(slug, repo, lockLease, { waveId, participants, pr, status, remote, target, observedAt, failingChecks, scope });
    }

    if (status.state === 'CLOSED') {
      const closedPr = Object.assign({}, pr, { state: 'CLOSED', observedAt });
      const tickets = writeWaveIntegration(slug, participants, (integration) => Object.assign(integration, {
        outcome: 'failed',
        reason: 'wave_pr_closed_unmerged',
        pr: closedPr,
        completedAt: observedAt,
      }));
      return Object.assign({}, scope, {
        ok: false,
        reason: 'wave_pr_closed_unmerged',
        pr: closedPr,
        ticket: tickets[0],
        ...(tickets.length === 1 ? {} : { tickets }),
        message: `PR #${pr.number} (${pr.url}) for wave ${waveId} was closed without merging; nothing was delivered. ${participants.join(', ')} stay pending. To deliver them again, assemble a new wave (integrate with wave, then integrate): it opens a new PR on its own branch, and PR #${pr.number} stays with wave ${waveId}. Rework only a participant whose candidate caused the close; accepted candidates need no rework. Reopening PR #${pr.number} helps only if its branch still holds what should land; integrate then re-reads it.`,
      });
    }

    if (status.checks === 'failure') {
      const named = failingChecks.length ? failingChecks.join(', ') : 'an unnamed check';
      const verification = Object.freeze({
        kind: 'suite',
        status: 'failed_check' as const,
        evidence: `PR #${pr.number} (${pr.url}) required checks failed: ${named}.`,
        failureIdentities: Object.freeze(failingChecks.slice()),
      });
      // The PR's checks are the wave gate: record their failure as the wave's delivery verdict.
      const gate = recordSubmissionWaveDelivery(slug, participants, { source: 'git', value: String(status.headSha || pr.headSha), observedAt }, verification);
      const failedPr = Object.assign({}, pr, { checks: 'failure', failingChecks, observedHeadSha: status.headSha, observedAt });
      const tickets = writeWaveIntegration(slug, participants, (integration) => Object.assign(integration, {
        outcome: 'failed',
        reason: 'wave_ci_failed',
        failingChecks,
        pr: failedPr,
        verify: verification,
        completedAt: observedAt,
      }));
      return Object.assign({}, scope, {
        ok: false,
        reason: 'wave_ci_failed',
        pr: failedPr,
        failingChecks,
        verify: verification,
        ...(gate.delivery ? { wave: gate.delivery } : {}),
        ticket: tickets[0],
        ...(tickets.length === 1 ? {} : { tickets }),
        message: `Wave ${waveId} failed its CI gate on PR #${pr.number} (${pr.url}); failing checks: ${named}. Recorded the gate failure; ${participants.join(', ')} stay pending: rework them with a fixed candidate or close them with supersede_submission after an integrated replacement. If the checks are re-run, integrate re-reads the PR.`,
      });
    }

    // OPEN with pending or passing checks: the PR still awaits its merge.
    const failed = current.filter((ticket: any) => ticket.submission.integration?.outcome !== AWAITING_MERGE_OUTCOME);
    if (failed.length) {
      // A re-run check or a reopened PR: the wave is awaiting merge again.
      const { observedHeadSha: _staleHead, ...openPr } = pr;
      writeWaveIntegration(slug, participants, (integration) => Object.assign(withoutReconcileFailure(integration), {
        outcome: AWAITING_MERGE_OUTCOME,
        pr: Object.assign({}, openPr, { state: 'OPEN', checks: status.checks, failingChecks: [], observedAt }),
      }), (wave) => {
        if (wave.delivery?.state !== 'delivered') {
          delete wave.delivery;
          wave.state = wave.gate?.state || wave.state;
        }
      });
      const restored = readWavePr(slug, waveId) || pr;
      return awaitingMergeResult(slug, waveId, participants, restored, `Wave ${waveId} is awaiting merge of PR #${pr.number} (${pr.url}) again; checks are ${status.checks}. No new PR was opened.`, { checks: status.checks });
    }
    return awaitingMergeResult(slug, waveId, participants, pr, `Wave ${waveId} is already awaiting merge of PR #${pr.number} (${pr.url}); checks are ${status.checks}. No new PR was opened.`, { checks: status.checks });
}

// MERGED: the merge commit must be on <remote>/<target> before the board calls
// the wave delivered. The delivery record then satisfies the integration close.
function reconcileMergedWavePr(slug: any, repo: string, lockLease: any, input: any) {
  const { waveId, participants, pr, status, remote, target, observedAt, failingChecks, scope } = input;
  const mergeCommit = String(status.mergeCommit || '').trim().toLowerCase();
  if (!FULL_COMMIT_RE.test(mergeCommit)) {
    return prDeliveryUnavailable(`gh reported PR #${pr.number} merged without a usable merge commit (${JSON.stringify(status.mergeCommit)}); nothing was recorded.`, scope);
  }
  const trackingRef = `refs/remotes/${remote}/${target}`;
  try {
    remoteGit(repo, ['remote', 'get-url', remote]);
    remoteGit(repo, ['fetch', '--no-tags', remote, `+refs/heads/${target}:${trackingRef}`]);
  } catch (error: any) {
    return prDeliveryUnavailable(`cannot fetch ${remote}/${target} to confirm the merge of PR #${pr.number}: ${integrationGitError(error)}. Nothing was recorded.`, scope);
  }
  lockLease.refresh();
  if (!commitReachableFrom(repo, mergeCommit, trackingRef)) {
    return Object.assign({}, scope, {
      ok: false,
      reason: 'wave_merge_unreachable',
      mergeCommit,
      message: `GitHub reports PR #${pr.number} (${pr.url}) merged as ${mergeCommit}, but that commit is not reachable from ${remote}/${target} after a fetch; nothing was recorded. Confirm where the PR merged, then integrate again.`,
    });
  }
  const upstream = `${remote}/${target}`;
  const checksNote = status.checks === 'failure' && failingChecks.length ? ` Checks failing at merge (not required by the merge gate): ${failingChecks.join(', ')}.` : '';
  const verification = Object.freeze({
    kind: 'suite',
    status: 'passed' as const,
    evidence: `PR #${pr.number} (${pr.url}) merged into ${upstream} as ${mergeCommit}; its required checks gated the merge.${checksNote}`,
  });
  const delivered = recordSubmissionWaveDelivery(slug, participants, { source: 'git', value: mergeCommit, observedAt }, verification);
  if (!delivered.ok) {
    return Object.assign({}, scope, {
      ok: false,
      reason: (delivered as any).reason || 'wave_delivery_failed',
      message: `PR #${pr.number} merged as ${mergeCommit}, but wave ${waveId} delivery could not be recorded: ${(delivered as any).message || (delivered as any).reason || delivered.delivery?.state}.`,
    });
  }
  const mergedPr = Object.assign({}, pr, {
    state: 'MERGED',
    mergeCommit,
    mergedHeadSha: status.headSha,
    checks: status.checks,
    failingChecks,
    observedAt,
  });
  // A singleton caller verifies the delivery itself (verifyIntegration flips
  // delivered to verified), exactly as local single-ticket delivery does; a wave
  // records verified directly, as local wave delivery does.
  const singleton = participants.length === 1;
  const tickets = writeWaveIntegration(slug, participants, (integration, ticket) => Object.assign(withoutReconcileFailure(integration), {
    mode: 'pr',
    outcome: singleton ? 'delivered' : 'verified',
    targetBranch: target,
    targetUpstream: upstream,
    pinnedRef: storedSubmissionGitRef(ticket),
    pinnedCommit: String(ticket.submission.commit || '').toLowerCase(),
    ...(Array.isArray(ticket.submission.changedPaths) ? { changedPaths: ticket.submission.changedPaths.slice() } : {}),
    deliveredAt: observedAt,
    ...(singleton ? {} : { verifiedAt: observedAt }),
    resultingHead: mergeCommit,
    deliveryCommit: mergeCommit,
    evidence: pr.url,
    verify: verification,
    pr: mergedPr,
  }));
  const pinnedCommits = tickets.map((ticket: any) => ticket.submission.integration.pinnedCommit);
  return {
    ok: true,
    state: PR_MERGED_STATE,
    waveId,
    participants,
    pr: mergedPr,
    tickets,
    ...(singleton ? { ticket: tickets[0] } : {}),
    wave: delivered.delivery,
    integration: {
      mode: 'pr',
      targetBranch: target,
      targetUpstream: upstream,
      resultingHead: mergeCommit,
      deliveryCommit: mergeCommit,
      evidence: pr.url,
      pr: mergedPr,
      participants,
      pinnedCommits,
      ...(singleton ? { pinnedRef: tickets[0].submission.integration.pinnedRef, pinnedCommit: pinnedCommits[0] } : {}),
      verify: verification,
    },
    message: `PR #${pr.number} (${pr.url}) merged as ${mergeCommit} on ${upstream}; wave ${waveId} is delivered and ${participants.join(', ')} close through integration.`,
  };
}

// Builds the wave merge on a throwaway worktree at base. The worktree is always
// removed; the resulting commit stays in the shared object store for the push.
function buildPrWave(repo: string, base: string, candidates: any[]) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'sidequest-wave-'));
  const worktree = path.join(parent, 'wave');
  let added = false;
  try {
    addIntegrationWorktree(repo, ['--detach', worktree, base]);
    added = true;
    for (const candidate of candidates) {
      if (candidate.submission.noOp) continue;
      try {
        integrationGit(worktree, ['merge', '--no-ff', '--no-edit', candidate.pinnedCommit]);
      } catch (error: any) {
        const conflictedPaths = unmergedIntegrationPaths(worktree);
        return { ok: false as const, conflict: true, candidate, conflictedPaths, message: integrationConflictMessage(error, conflictedPaths) };
      }
    }
    return { ok: true as const, headSha: integrationGit(worktree, ['rev-parse', 'HEAD']).toLowerCase() };
  } catch (error: any) {
    return { ok: false as const, conflict: false, conflictedPaths: [] as string[], message: integrationGitError(error) };
  } finally {
    try {
      // A `worktree add` killed mid-checkout leaves its registration locked
      // ("initializing"), which prune skips; the second --force removes it.
      integrationGit(repo, ['worktree', 'remove', '--force', ...(added ? [] : ['--force']), worktree]);
    } catch (_) {
      // Never registered, or already gone: rmSync and prune below still clear it.
    }
    try {
      fs.rmSync(parent, { recursive: true, force: true });
    } catch (_) {
      // Best effort: a leftover temp dir is harmless once git forgets it.
    }
    try {
      integrationGit(repo, ['worktree', 'prune']);
    } catch (_) {
      // Best effort.
    }
  }
}

// Undoes this attempt's push so a failed open leaves no remote state. The
// lease deletes the branch only while it still holds the commit pushed here;
// deleting a PR's head branch also closes that PR.
function withdrawWaveBranch(repo: string, remote: string, branch: string, headSha: string) {
  try {
    remoteGit(repo, ['push', `--force-with-lease=refs/heads/${branch}:${headSha}`, remote, `:refs/heads/${branch}`]);
    return { withdrawn: true, note: ` The pushed branch ${branch} was deleted from ${remote}.` };
  } catch (error: any) {
    return { withdrawn: false, note: ` The pushed branch ${branch} is still on ${remote} (delete failed: ${integrationGitError(error)}); delete it before retrying.` };
  }
}

// SQ-374: opening a wave PR is restart-safe. Before its first external side
// effect (the push) integrate records the open it is about to make on every
// participant's wave record, adds the PR to that record as soon as gh creates
// it, and markWaveAwaitingMerge drops the record when it writes the durable PR.
// A process that dies in between leaves a pushed branch, maybe a PR with
// auto-merge armed, and this record, so the next integrate adopts that open
// instead of refusing the branch it finds. A branch or PR that the record does
// not describe still refuses. Reassembling the wave replaces the wave record and
// so discards the record with it.
function writeWavePrOpening(slug: any, waveId: string, opening: any) {
  const now = new Date().toISOString();
  return transaction(() => {
    const checked = awaitingMergeParticipants(slug, waveId, { number: 0 });
    if (!checked.ok) return checked;
    for (const ticket of (checked as any).tickets) {
      ticket.submission.wave.prOpening = { ...opening };
      ticket.updatedAt = now;
      putTicket(slug, ticket);
    }
    return { ok: true };
  });
}

// Drops the record once the open it describes is withdrawn.
function clearWavePrOpening(slug: any, waveId: string) {
  const now = new Date().toISOString();
  transaction(() => {
    for (const ticket of listTickets(slug)) {
      if (ticket?.submission?.wave?.id !== waveId || !ticket.submission.wave.prOpening) continue;
      delete ticket.submission.wave.prOpening;
      ticket.updatedAt = now;
      putTicket(slug, ticket);
    }
  });
}

// The interrupted open this wave recorded, when every participant holds the
// same one for this branch, remote and base; otherwise null.
function recordedWavePrOpening(tickets: any[], waveId: string, branch: string, remote: string, base: string) {
  const openings = tickets.map((ticket: any) => ticket?.submission?.wave?.prOpening || null);
  const first = openings[0];
  if (!first || first.waveId !== waveId || first.branch !== branch || first.remote !== remote || first.base !== base) return null;
  if (!FULL_COMMIT_RE.test(String(first.headSha || ''))) return null;
  if (first.pr && !(Number.isSafeInteger(Number(first.pr.number)) && Number(first.pr.number) > 0)) return null;
  const key = JSON.stringify(first);
  return openings.every((opening: any) => opening && JSON.stringify(opening) === key) ? first : null;
}

// The commit `git ls-remote --heads` lists for exactly refs/heads/<branch>, or ''.
function remoteBranchHead(listing: string, branch: string) {
  for (const line of String(listing || '').split('\n')) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (ref === `refs/heads/${branch}`) return String(sha || '').toLowerCase();
  }
  return '';
}

// Adopts the PR an interrupted integrate opened for this wave: confirms GitHub
// still reports that PR at the recorded head, re-arms auto-merge while it is
// open (the process may have died before arming it), records awaiting-merge,
// then reconciles it under the same delivery lock, so a PR that already merged
// closes its participants now. Refusals record nothing and keep the record, so
// a retry adopts again.
async function adoptWavePrOpening(slug: any, repo: string, lockLease: any, port: GitHubPrPort, ctx: any) {
  const { waveId, opening, scope, requested, channel, opts } = ctx;
  const pr = {
    number: Number(opening.pr.number),
    url: String(opening.pr.url || ''),
    branch: opening.branch,
    headSha: opening.headSha,
    base: opening.base,
    openedAt: String(opening.pr.openedAt || opening.startedAt || new Date().toISOString()),
  };
  const adoptScope = Object.assign({}, scope, { pr: { number: pr.number, url: pr.url } });
  const kept = `The board keeps its record of the interrupted open of wave ${waveId}, so the next integrate tries to adopt PR #${pr.number} again; to start over instead, close that PR and delete ${pr.branch}.`;
  let status: any;
  try {
    status = await port.viewPr({ cwd: repo, number: pr.number });
  } catch (error: any) {
    return prDeliveryUnavailable(`gh pr view failed for PR #${pr.number} (${pr.url}), opened by an interrupted integrate of wave ${waveId}: ${prPortFailureCause(error)}. Nothing was recorded. ${kept}`, adoptScope);
  }
  lockLease.refresh();
  const observedHead = String(status?.headSha || '').toLowerCase();
  if (!status || Number(status.number) !== pr.number || observedHead !== pr.headSha) {
    const seen = status ? `PR #${status.number} at head ${observedHead || 'unknown'}` : 'no PR';
    return prDeliveryUnavailable(`PR #${pr.number} does not match the interrupted open of wave ${waveId}: GitHub reports ${seen}, the board recorded head ${pr.headSha}. Nothing was recorded and the PR was not adopted. Close any PR from ${pr.branch} and delete that branch, then retry.`, adoptScope);
  }
  if (status.state === 'OPEN') {
    try {
      await port.enableAutoMerge({ cwd: repo, number: pr.number });
    } catch (error: any) {
      return prDeliveryUnavailable(`gh pr merge --auto failed re-arming PR #${pr.number} (${pr.url}), opened by an interrupted integrate of wave ${waveId}: ${prPortFailureCause(error)}. Nothing was recorded. ${kept}`, adoptScope);
    }
    lockLease.refresh();
  }
  const marked: any = markWaveAwaitingMerge(slug, waveId, pr);
  if (!marked.ok) return Object.assign({}, marked, adoptScope);
  const reconciled: any = await reconcileWavePrLocked(slug, requested, channel, opts, repo, lockLease);
  const note = `Adopted PR #${pr.number} (${pr.url}), opened for wave ${waveId} by an integrate that stopped before recording it${status.state === 'OPEN' ? ', and re-armed its auto-merge' : ''}.`;
  return Object.assign({}, reconciled, { adopted: true, message: `${note} ${reconciled.message || reconciled.reason || ''}`.trim() });
}

async function integrateSubmissionPr(slug: any, refs: string[], channel: PrDeliveryChannel, opts?: any) {
  opts = opts || {};
  const requested = Array.from(new Set(refs.map((ref) => String(ref || '').trim()).filter(Boolean)));
  if (!requested.length) return { ok: false, reason: 'wave_participants_required', message: 'Delivery requires one or more assembled participant refs.' };
  const existing = existingWavePr(slug, requested);
  if (existing) return existing.ok ? reconcileWavePr(slug, requested, channel, opts) : existing;
  const firstTicket = getTicket(slug, requested[0]);
  if (channel.invalid) return prDeliveryUnavailable(`the board deliveryChannel cannot be resolved: ${channel.invalid}`, { ticket: firstTicket });
  const remote = String(channel.remote || '');
  const target = String(channel.target || '');
  if (!isSafeRefComponent(remote)) return prDeliveryUnavailable(`remote ${JSON.stringify(remote)} is not a safe remote name.`, { ticket: firstTicket });
  if (!isSafeBranchName(target)) return prDeliveryUnavailable(`target ${JSON.stringify(target)} is not a safe branch name.`, { ticket: firstTicket });

  let tickets: any[];
  let wave: any;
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
  const scope: any = singleton ? { ticket: tickets[0] } : { ticket: tickets[0], tickets };
  if (typeof branch !== 'string') return Object.assign({ ok: false, reason: branch.code, message: branch.message }, scope);
  Object.assign(scope, { waveId: wave.id, branch });
  // The same checks markWaveAwaitingMerge runs, before anything leaves this machine.
  const markable = awaitingMergeParticipants(slug, wave.id, { number: 0 });
  if (!markable.ok) return Object.assign({}, markable, scope);

  const repo = String(readMeta(slug)?.path || '');
  if (!repo) return Object.assign({ ok: false, reason: 'integration_target_unavailable' }, scope);
  let lock: string;
  try {
    lock = deliveryLockPath(repo);
  } catch (error: any) {
    return Object.assign({ ok: false, reason: 'integration_target_unavailable', message: integrationGitError(error) }, scope);
  }
  const lockLease = acquireLock(lock, { wait: false });
  if (!lockLease) return deliveryInProgress(tickets[0]);
  try {
    lockLease.refresh();
    // A concurrent integrate may have opened the PR between the check above and
    // this lock. It was just opened, so report it as recorded; the next integrate reconciles it.
    const raced: any = existingWavePr(slug, requested);
    if (raced) {
      return raced.ok
        ? awaitingMergeResult(slug, raced.waveId, raced.participants, raced.pr, `Wave ${raced.waveId} is already awaiting merge of PR #${raced.pr.number} (${raced.pr.url}); no new PR was opened.`)
        : raced;
    }

    const candidates: any[] = [];
    for (const ticket of tickets) {
      const submission = ticket.submission;
      const gitRef = storedSubmissionGitRef(ticket);
      let pinnedCommit: string;
      try {
        pinnedCommit = integrationGit(repo, ['rev-parse', '--verify', `${gitRef}^{commit}`]).toLowerCase();
      } catch (error: any) {
        return Object.assign({}, scope, { ok: false, reason: 'pinned_ref_missing', ticket, message: `${gitRef} is unavailable: ${integrationGitError(error)}` });
      }
      if (pinnedCommit !== String(submission.commit).toLowerCase()) {
        return Object.assign({}, scope, { ok: false, reason: 'pinned_ref_mismatch', ticket, message: `${gitRef} points to ${pinnedCommit}, not submitted ${submission.commit}.` });
      }
      candidates.push({ ticket, submission, gitRef, pinnedCommit });
    }

    try {
      remoteGit(repo, ['remote', 'get-url', remote]);
    } catch (error: any) {
      return prDeliveryUnavailable(`remote ${remote} is not configured: ${integrationGitError(error)}`, scope);
    }
    const port: GitHubPrPort = opts.prPort || gitHubPrPort || createGhPrPort();
    // An earlier integrate of this wave created its PR and stopped before
    // recording awaiting-merge. Adopt that PR whether or not its branch is still
    // there: a merged PR may have had its head branch deleted.
    const recorded = recordedWavePrOpening(tickets, wave.id, branch, remote, target);
    if (recorded?.pr) {
      return await adoptWavePrOpening(slug, repo, lockLease, port, { waveId: wave.id, opening: recorded, scope, requested, channel, opts });
    }
    let base: string;
    let resumed: any = null;
    try {
      remoteGit(repo, ['fetch', '--no-tags', remote, `+refs/heads/${target}:refs/remotes/${remote}/${target}`]);
      lockLease.refresh();
      base = integrationGit(repo, ['rev-parse', '--verify', `refs/remotes/${remote}/${target}^{commit}`]).toLowerCase();
      const branchOnRemote = remoteGit(repo, ['ls-remote', '--heads', remote, `refs/heads/${branch}`]);
      lockLease.refresh();
      if (branchOnRemote) {
        // The branch an earlier integrate pushed before it stopped: open its PR
        // without rebuilding or re-pushing. Anything else on that branch refuses.
        const remoteHead = remoteBranchHead(branchOnRemote, branch);
        if (!recorded || remoteHead !== recorded.headSha) {
          const at = remoteHead ? ` at ${remoteHead}` : '';
          const record = recorded ? ` (the interrupted open this board recorded pushed ${recorded.headSha})` : '';
          return prDeliveryUnavailable(`branch ${branch} already exists on ${remote}${at} and no board record holds its PR${record}; integrate never force-pushes. Close any PR from that branch and delete it, then retry.`, scope);
        }
        resumed = recorded;
      }
    } catch (error: any) {
      return prDeliveryUnavailable(`cannot read ${remote}/${target}: ${integrationGitError(error)}`, scope);
    }

    let headSha: string;
    let opening: any;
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
            reason: 'wave_delivery_error',
            message: `Wave ${wave.id} could not be built in its temporary worktree: ${built.message} Nothing was pushed, no PR was opened, and no ticket changed.`,
          });
        }
        if (singleton) {
          return integrationFailure(slug, tickets[0], {
            reason: 'merge_failed',
            conflictedPaths: built.conflictedPaths,
            message: `${built.message} If the conflict is resolved and delivered outside this integration attempt, record that exact delivery with integrate deliveryCommit and reason; it still requires the bound review and a passing merged-tree gate.`,
            before: base,
            waveId: wave.id,
            branch,
          });
        }
        return Object.assign({}, scope, { ok: false, reason: 'wave_delivery_failed', before: base, conflictedPaths: built.conflictedPaths, message: built.message });
      }
      headSha = built.headSha;
      if (headSha === base) {
        return prDeliveryUnavailable(`wave ${wave.id} adds no commits over ${remote}/${target}, so there is nothing to open a PR for. If its candidates already landed, record that delivery with integrate deliveryCommit.`, scope);
      }

      // Record the open before anything leaves this machine, so a process that
      // dies after the push leaves a branch the next integrate can adopt.
      opening = { waveId: wave.id, branch, remote, base: target, headSha, startedAt: new Date().toISOString() };
      const intent: any = writeWavePrOpening(slug, wave.id, opening);
      if (!intent.ok) return Object.assign({}, intent, scope);
      try {
        remoteGit(repo, ['push', remote, `${headSha}:refs/heads/${branch}`]);
      } catch (error: any) {
        // The record stays: a push that reached the remote before failing is adopted next time.
        return prDeliveryUnavailable(`push of ${branch} to ${remote} failed: ${integrationGitError(error)}`, scope);
      }
      lockLease.refresh();
    }

    // A failure from here on withdraws the branch. The record goes with it; if
    // the branch survives, the record stays so the next integrate can adopt it.
    const withdraw = () => {
      const withdrawal = withdrawWaveBranch(repo, remote, branch, headSha);
      if (withdrawal.withdrawn) clearWavePrOpening(slug, wave.id);
      return withdrawal;
    };
    const text = wavePullRequestText(repo, tickets);
    let created: { number: number; url: string };
    try {
      created = await port.createPr({ cwd: repo, head: branch, base: target, title: text.title, body: text.body });
    } catch (error: any) {
      const withdrawal = withdraw();
      return prDeliveryUnavailable(`gh pr create failed: ${prPortFailureCause(error)}.${withdrawal.note}`, scope);
    }
    lockLease.refresh();
    const pr = { number: Number(created?.number), url: String(created?.url || ''), branch, headSha, base: target, openedAt: new Date().toISOString() };
    const opened = { number: pr.number, url: pr.url };
    const record = validateWavePullRequest(wave.id, pr);
    if ('code' in record) {
      const withdrawal = withdraw();
      return prDeliveryUnavailable(`gh pr create returned an unusable PR (${record.message}).${withdrawal.note}`, Object.assign({}, scope, { pr: opened }));
    }
    const noted: any = writeWavePrOpening(slug, wave.id, Object.assign({}, opening, { pr: { number: pr.number, url: pr.url, openedAt: pr.openedAt } }));
    if (!noted.ok) {
      const withdrawal = withdraw();
      const orphan = withdrawal.withdrawn ? ` PR #${pr.number} closed with its branch.` : ` PR #${pr.number} (${pr.url}) is open without auto-merge and the board did not record it; close it before retrying.`;
      return Object.assign({}, noted, scope, { pr: opened, message: `${noted.message || noted.reason}${withdrawal.note}${orphan}` });
    }
    try {
      await port.enableAutoMerge({ cwd: repo, number: pr.number });
    } catch (error: any) {
      const withdrawal = withdraw();
      const orphan = withdrawal.withdrawn
        ? ` PR #${pr.number} closed with its branch.`
        : ` PR #${pr.number} (${pr.url}) is open without auto-merge; the board kept its record of this open, so the next integrate adopts the PR and retries auto-merge. To start over instead, close the PR and delete ${branch}.`;
      return prDeliveryUnavailable(`gh pr merge --auto failed for PR #${pr.number}: ${prPortFailureCause(error)}.${withdrawal.note}${orphan}`, Object.assign({}, scope, { pr: opened }));
    }
    lockLease.refresh();
    const marked = markWaveAwaitingMerge(slug, wave.id, pr);
    if (!marked.ok) {
      const withdrawal = withdraw();
      const orphan = withdrawal.withdrawn
        ? ` PR #${pr.number} closed with its branch.`
        : ` PR #${pr.number} (${pr.url}) is open with auto-merge enabled and the board did not record it; disable auto-merge or close it before retrying.`;
      return Object.assign({}, marked, scope, { pr: opened, message: `${(marked as any).message || (marked as any).reason}${withdrawal.note}${orphan}` });
    }
    const participants: string[] = (marked as any).participants;
    const current = participants.map((ref: string) => getTicket(slug, ref));
    return {
      ok: true,
      state: AWAITING_MERGE_OUTCOME,
      waveId: wave.id,
      participants,
      pr: (marked as any).pr,
      tickets: current,
      ...(singleton ? { ticket: current[0] } : {}),
      ...(resumed ? { resumed: true } : {}),
      message: `${resumed ? `Resumed an interrupted integrate of wave ${wave.id} from its already-pushed branch ${branch}. ` : ''}Opened PR #${pr.number} (${pr.url}) for wave ${wave.id} with auto-merge; ${participants.join(', ')} stay doing until the merge is reconciled by integrate.`,
    };
  } finally {
    lockLease.refresh();
    releaseLock(lock, lockLease);
  }
}

function integrateSubmissionUnlocked(slug?: any, idOrRef?: any, opts?: any) {
  opts = opts || {};
  const preflight = validateIntegrationSubmission(slug, idOrRef);
  if (!preflight.ok) return preflight;
  let ticket = preflight.ticket;
  const project = readMeta(slug);
  const mode = normalizeDeliveryMode(opts.mode);
  const target = opts.target;
  if (!project?.path || !target || !target.branch) return { ok: false, reason: 'integration_target_unavailable', ticket };
  const repo = resolveDeliveryCheckout(project.path, target.branch);
  // The merged-tree gate runs in the checkout that received the delivery.
  const verifyOpts = { ...opts, cwd: opts.cwd || repo };
  let checkoutState: string[];
  try {
    checkoutState = integrationTargetCheckoutState(repo);
  } catch (error: any) {
    return { ok: false, reason: 'integration_target_unavailable', ticket, message: integrationGitError(error) };
  }
  if (checkoutState.length) {
    return {
      ok: false,
      reason: 'integration_target_dirty',
      ticket,
      checkoutState,
      message: integrationTargetDirtyMessage(mode, checkoutState),
    };
  }
  const assembled = ensureSingletonAssembledWave(slug, idOrRef, opts);
  if (!assembled.ok) return assembled;
  const admitted = validateIntegrationSubmission(slug, idOrRef, { requireAssembledWave: true });
  if (!admitted.ok) return admitted;
  ticket = admitted.ticket;
  const submission = ticket.submission;
  const gitRef = storedSubmissionGitRef(ticket);
  let pinnedCommit: string;
  let changedPaths: string[];
  let delivered: { commit: string; targetBranch: string; resultingHead: string } | null = null;
  try {
    pinnedCommit = integrationGit(repo, ['rev-parse', '--verify', `${gitRef}^{commit}`]).toLowerCase();
    if (pinnedCommit !== String(submission.commit).toLowerCase()) {
      return { ok: false, reason: 'pinned_ref_mismatch', ticket, message: `${gitRef} points to ${pinnedCommit}, not submitted ${submission.commit}.` };
    }
    changedPaths = changedIntegrationPaths(repo, submission);
  } catch (error: any) {
    return { ok: false, reason: 'pinned_ref_missing', ticket, message: `${gitRef} is unavailable: ${integrationGitError(error)}` };
  }
  const recorded = updateSubmissionIntegration(slug, ticket.id, {
    mode,
    targetBranch: target.branch,
    targetUpstream: target.upstream,
    pinnedRef: gitRef,
    pinnedCommit,
    changedPaths,
    recordedAt: new Date().toISOString(),
    outcome: 'pending',
  });
  if (!recorded.ok) return recorded;
  try {
    const currentBranch = integrationGit(repo, ['branch', '--show-current']);
    if (currentBranch !== target.branch) {
      return integrationFailure(slug, ticket, { reason: 'branch_not_checked_out', message: `${target.branch} must be checked out before integration; currently on ${currentBranch || 'detached HEAD'}.` });
    }
    if ('scopeValidation' in admitted && admitted.scopeValidation?.reconciled) {
      const resultingHead = integrationGit(repo, ['rev-parse', 'HEAD']);
      const verify = verifyDeliveredSubmission(slug, ticket, verifyOpts);
      const acceptedVerify = verificationAccepted(verify);
      if (!acceptedVerify) {
        return integrationFailure(slug, ticket, {
          reason: `${verificationOutcome(verify)}_existing_delivery`,
          verify,
          message: `${ticket.ref} is already on ${target.branch}, but verification returned ${verify.status}: ${verify.command || `verification ${verify.status}`}. Log: ${verify.logPath || 'not created'}.${verificationRepinHint(ticket, verify)}`,
        });
      }
      delivered = { commit: pinnedCommit, targetBranch: target.branch, resultingHead };
      const waveDelivery = recordTicketWaveDelivery(slug, ticket, { source: 'git', value: resultingHead, observedAt: new Date().toISOString() }, verify);
      if (!waveDelivery.ok) return integrationFailure(slug, ticket, { reason: waveDelivery.reason, verify, message: waveDelivery.message });
      const result = updateSubmissionIntegration(slug, ticket.id, {
        outcome: 'delivered',
        deliveredAt: new Date().toISOString(),
        resultingHead,
        verify,
        reconciled: true,
        deliveredFiles: changedPaths,
        ignoredDirtyPaths: [],
      });
      return result.ok ? { ok: true, ticket: result.ticket, integration: result.ticket.submission.integration } : deliveryRecordFailure(ticket, delivered, result);
    }
    const before = integrationGit(repo, ['rev-parse', 'HEAD']);
    const commits = Array.isArray(submission.commits) && submission.commits.length ? submission.commits : [submission.commit];
    if (!submission.noOp && mode === 'merge') {
      try {
        integrationGit(repo, ['merge', '--no-ff', '--no-edit', pinnedCommit]);
      } catch (error: any) {
        const conflictedPaths = unmergedIntegrationPaths(repo);
        const message = integrationConflictMessage(error, conflictedPaths);
        try {
          restoreCleanIntegrationCheckout(repo, before);
        } catch (rollbackError: any) {
          return integrationFailure(slug, ticket, {
            reason: 'merge_failed_rollback_failed',
            conflictedPaths,
            before,
            message: `${message} Rollback failed: ${integrationGitError(rollbackError)}`,
          });
        }
        return integrationFailure(slug, ticket, { reason: 'merge_failed', conflictedPaths, message: `${message} If the conflict is resolved and delivered outside this integration attempt, record that exact delivery with integrate deliveryCommit and reason; it still requires the bound review and a passing merged-tree gate.`, before });
      }
    } else if (!submission.noOp) {
      for (const commit of commits) {
        try {
          integrationGit(repo, ['cherry-pick', ...(mode === 'apply' ? ['--no-commit'] : []), commit]);
        } catch (error: any) {
          const conflictedPaths = unmergedIntegrationPaths(repo);
          const message = integrationConflictMessage(error, conflictedPaths);
          try {
            restoreCleanIntegrationCheckout(repo, before);
          } catch (rollbackError: any) {
            return integrationFailure(slug, ticket, {
              reason: `${mode}_failed_rollback_failed`,
              failedCommit: commit,
              before,
              conflictedPaths,
              message: `${message} Rollback failed: ${integrationGitError(rollbackError)}`,
            });
          }
          return integrationFailure(slug, ticket, {
            reason: `${mode}_failed`,
            failedCommit: commit,
            before,
            conflictedPaths,
            message: `${message} If the conflict is resolved and delivered outside this integration attempt, record that exact delivery with integrate deliveryCommit and reason; it still requires the bound review and a passing merged-tree gate.`,
          });
        }
      }
    }
    const resultingHead = integrationGit(repo, ['rev-parse', 'HEAD']);
    const deliveredFiles = mode === 'apply'
      ? Array.from(new Set([
        ...integrationGit(repo, ['diff', '--name-only']).split(/\r?\n/).filter(Boolean),
        ...integrationGit(repo, ['diff', '--cached', '--name-only']).split(/\r?\n/).filter(Boolean),
      ]))
      : changedPaths;
    const verify = verifyDeliveredSubmission(slug, ticket, verifyOpts);
    const acceptedVerify = verificationAccepted(verify);
    if (!acceptedVerify) return postMergeVerificationFailure(slug, ticket, verify, repo, mode, before, resultingHead, target.branch);
    delivered = { commit: pinnedCommit, targetBranch: target.branch, resultingHead };
    const waveDelivery = recordTicketWaveDelivery(slug, ticket, { source: 'git', value: resultingHead, observedAt: new Date().toISOString() }, verify);
    if (!waveDelivery.ok) return postMergeVerificationFailure(slug, ticket, verify, repo, mode, before, resultingHead, target.branch);
    const result = updateSubmissionIntegration(slug, ticket.id, {
      outcome: 'delivered',
      deliveredAt: new Date().toISOString(),
      resultingHead,
      verify,
      dirtyFiles: mode === 'apply' ? deliveredFiles : [],
      deliveredFiles,
      ignoredDirtyPaths: [],
    });
    return result.ok ? { ok: true, ticket: result.ticket, integration: result.ticket.submission.integration } : deliveryRecordFailure(ticket, delivered, result);
  } catch (error: any) {
    if (delivered) return deliveryRecordFailure(ticket, delivered, error);
    return integrationFailure(slug, ticket, { reason: 'integration_error', message: integrationGitError(error) });
  }
}

function sharedTreeDescendantPaths(slug: any, ticket: any, range: any, admittedScope: string[]) {
  const candidate = Array.isArray(range?.commits) ? range.commits[range.commits.length - 1] : null;
  if (dispatchState(ticket)?.sharedTree !== true || !candidate || !range?.upstreamCommit || !admittedScope.length) {
    return { ok: true, paths: [] };
  }
  let root: string;
  try {
    root = commitScope.repoRoot(String(readMeta(slug)?.path || ''));
  } catch (error: any) {
    return { ok: false, message: error?.message || String(error) };
  }
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', candidate, range.upstreamCommit], { cwd: root, encoding: 'utf8', windowsHide: true });
  } catch (error: any) {
    if (error?.status === 1) return { ok: true, paths: [] };
    return { ok: false, message: error?.message || String(error) };
  }
  try {
    const paths: string[] = String(execFileSync('git', ['diff', '--name-only', `${candidate}..${range.upstreamCommit}`, '--', ...admittedScope], { cwd: root, encoding: 'utf8', windowsHide: true }))
      .split(/\r?\n/)
      .map((file: string) => file.trim())
      .filter(Boolean);
    return { ok: true, paths: Array.from(new Set(paths)) };
  } catch (error: any) {
    return { ok: false, message: error?.message || String(error) };
  }
}

// `commandVerificationResult` reports a mismatch without naming the command it wanted, which
// leaves an executor guessing at the one string it has to reproduce. Name it, JSON-quoted so
// whitespace and nested quotes stay visible.
//
// The empty branch is a guard, not a reachable state: `commandVerificationResult` runs only
// behind `if (requirement.command)` and takes `expectedEvidence` from that same value, so a
// mismatch always carries a command today. It is kept because the requirement is untyped here,
// and an empty expected command is precisely the case an executor could never act on.
function withExpectedCommandDetail(verification: any) {
  if (verification?.diagnostic?.code !== 'executor_verify_mismatch') return verification;
  const expected = String(verification.expectedEvidence ?? '');
  const detail = expected
    ? ` Expected command: ${JSON.stringify(expected)}.`
    : ` Expected command: "" -- the pinned requirement carries no command, so no captured evidence can match it.`
      + ` Re-pin this ticket's verify with update({ref, verify}) before resubmitting.`;
  return Object.assign({}, verification, {
    diagnostic: Object.assign({}, verification.diagnostic, {
      message: `${verification.diagnostic.message}${detail}`,
    }),
  });
}

function submissionVerificationResult(ticket: any, sourceRevision: any, verify: any, candidateCommit?: any, by?: any, repo?: string | null) {
  const requirement = pinnedVerificationRequirement(ticket);
  const captureOptions = () => ({
    ...captureWaiverOptions(ticket, by),
    carriedCandidates: releaseFragmentOnlyAncestors(repo || null, recordedVerificationCaptures(ticket), String(candidateCommit || '')),
  });
  const evidence = String(verify || '').trim();
  if (requirement.kind === 'attestation' || sourceRevision != null) {
    const artifact = sourceRevision ? sourceRevision.value : requirement.artifact;
    const error = attestationErrors(evidence, artifact)[0];
    const result = error
      ? { kind: 'attestation', status: 'failed_check', evidence: error, failureIdentities: ['attestation:evidence-contract'] }
      : { kind: 'attestation', status: 'attestation', evidence };
    return { result, expectedEvidence: null, ...(error ? { diagnostic: { code: 'invalid_verify', message: error, retryable: true } } : {}) };
  }
  if (requirement.kind === 'manual') {
    const error = evidence ? null : 'manual verification requires evidence from the prepared verifier contract';
    const result = error
      ? { kind: 'manual', status: 'failed_check', evidence: error, failureIdentities: ['manual:evidence-required'] }
      : { kind: 'manual', status: 'manual', evidence, command: requirement.command || null };
    return { result, expectedEvidence: null, ...(error ? { diagnostic: { code: 'invalid_verify', message: error, retryable: true } } : {}) };
  }
  if (requirement.kind === 'custom' && requirement.evidenceContract === 'legacy project verifier was not recorded' && evidence) {
    const error = verifyCommandError(evidence);
    if (error) {
      return {
        result: { kind: 'custom', status: 'failed_check', evidence: error, failureIdentities: ['custom:invalid-fallback'] },
        expectedEvidence: null,
        diagnostic: { code: 'invalid_verify', message: error, retryable: true },
      };
    }
    if (manualVerify(evidence)) return { result: { kind: 'custom', status: 'manual', evidence }, expectedEvidence: null };
  }
  if (requirement.command && evidence !== requirement.command) {
    return commandVerificationResult(requirement, evidence, recordedVerificationCaptures(ticket), ticket.ref, {
      source: 'git',
      value: String(candidateCommit || '').trim().toLowerCase(),
    }, String(ticket.dispatchNonce || ''), captureOptions());
  }
  if (requirement.command) {
    const error = verifyCommandError(requirement.command);
    if (error) {
      return {
        result: { kind: requirement.kind, status: 'could_not_run', evidence: error, command: requirement.command, failureIdentities: ['could_not_run:invalid-command'] },
        expectedEvidence: requirement.command,
        diagnostic: { code: 'invalid_verify', message: error, retryable: true },
      };
    }
    return commandVerificationResult(requirement, evidence, recordedVerificationCaptures(ticket), ticket.ref, {
      source: 'git',
      value: String(candidateCommit || '').trim().toLowerCase(),
    }, String(ticket.dispatchNonce || ''), captureOptions());
  }
  if (requirement.kind === 'custom' && requirement.evidenceContract === 'legacy project verifier was not recorded' && !evidence) {
    return { result: { kind: 'custom', status: 'passed', evidence: requirement.evidenceContract }, expectedEvidence: null };
  }
  const error = evidence ? null : `required ${requirement.kind} verification evidence is missing`;
  const result = error
    ? { kind: requirement.kind, status: 'failed_check', evidence: error, failureIdentities: [`${requirement.kind}:evidence-required`] }
    : { kind: requirement.kind, status: 'passed', evidence };
  return { result, expectedEvidence: null, ...(error ? { diagnostic: { code: 'invalid_verify', message: error, retryable: true } } : {}) };
}

function submissionAdmissionDecision(slug: any, ticket: any, by: string, opts: any, sourceRevision: any, pinnedBaseline: any, range: any, verify: any, changedSurfaces: string[]) {
  const adapterFacts = opts.admissionFacts || {};
  const sourceRevisionFacts = sourceRevision && isSourceRevisionAdapterFacts(opts.admissionFacts)
    ? opts.admissionFacts
    : null;
  const sourceRevisionResolution = sourceRevisionFacts?.baseline || null;
  const verification = withExpectedCommandDetail(submissionVerificationResult(ticket, sourceRevision, verify, opts.commit, by, captureCarryRepo(slug, opts)));
  const completion = sourceRevision
    ? { ok: true }
    : completionTreeCheck(slug, ticket, { explicitNoOp: range?.noOp === true });
  const admitted = adapterFacts.admittedScope || executionScope(slug, ticket);
  const scope = adapterFacts.scope || commitScope.ticketCommitScope(admitted, ticket.files, ticket.ref);
  const descendantPaths = sourceRevision ? { ok: true, paths: [] } : sharedTreeDescendantPaths(slug, ticket, range, scope);
  const staleDescendantPaths: string[] = descendantPaths.ok && Array.isArray(descendantPaths.paths) ? descendantPaths.paths : [];
  const submittedSurfaces = sourceRevision ? changedSurfaces : range?.changedPaths || [];
  const inherited = inheritedDirtyPaths(slug, ticket);
  const reportedPaths = submissionUnscopedPaths(opts.unscopedPaths);
  const inheritedPaths = reportedPaths.filter((file: string) => inherited.has(dirtyPathKey(file)));
  const unsubmittedWorkingPaths = sharedTreeUnsubmittedWorkingPaths(ticket, range, reportedPaths, inherited);
  const excludedWorkingPaths = new Set([...inheritedPaths, ...unsubmittedWorkingPaths].map(dirtyPathKey));
  const gatedPaths = reportedPaths.filter((file: string) => !excludedWorkingPaths.has(dirtyPathKey(file)));
  const readiness = submissionReadiness({ unscopedPaths: gatedPaths });
  const rejected = rejectionHistory(ticket);
  const rejectedSource = sourceRevision && rejected.find((entry: any) => sameSourceRevision(entry.sourceRevision, sourceRevision));
  const submittedCommits = range?.commits?.length ? range.commits : [String(opts.commit || '').trim().toLowerCase()];
  const rejectedCommit = !sourceRevision && rejected
    .map((entry: any) => String(entry?.commit || '').trim().toLowerCase())
    .find((candidate: string) => candidate && submittedCommits.some((submittedCommit: string) => candidate === submittedCommit || candidate.startsWith(submittedCommit) || submittedCommit.startsWith(candidate)));
  const duplicate = adapterFacts.duplicate || (rejectedSource
    ? { identity: `${sourceRevision.source}:${sourceRevision.value}`, diagnostic: { code: 'rejected_submission_reused', message: `submit: refused ${ticket.ref}; source revision ${sourceRevision.source}:${sourceRevision.value} was previously rejected. Submit a different immutable revision.`, retryable: false } }
    : rejectedCommit
      ? { identity: rejectedCommit, diagnostic: { code: 'rejected_submission_reused', message: `submit: refused ${ticket.ref}; admitted range contains previously rejected commit ${rejectedCommit}. Create and verify a range without any rejected commit before submitting.`, retryable: false } }
      : { identity: null });
  const decision = decideSubmissionAdmission({
    ticket,
    authority: {
      authority: { actor: by, operation: 'submit' },
      claimOwner: String(ticket.claim?.by || '').trim() || null,
      submittedOwner: String(ticket.submission?.by || '').trim() || null,
      ...(ticket.claim || !ticket.claimRelease ? {} : {
        claimReleaseDiagnostic: {
          code: 'not_claimed',
          message: autoReleasedClaimMessage(ticket.ref, ticket.claimRelease),
          retryable: true,
        },
      }),
      terminal: ticket.status === 'done',
      allowSubmittedOwner: opts.force === true,
    },
    completion: { complete: completion.ok, ...(completion.ok ? {} : { diagnostic: { code: completion.reason, message: completion.message, retryable: true } }) },
    verification,
    candidate: sourceRevision || { source: 'git', value: String(opts.commit || '').trim().toLowerCase(), observedAt: new Date().toISOString() },
    baseline: sourceRevision
      ? {
        candidateExists: sourceRevisionResolution?.candidateExists ?? null,
        containsCandidate: sourceRevisionResolution?.containsCandidate ?? null,
        ...(sourceRevisionFacts ? {
          candidate: sourceRevisionFacts.candidate,
          dispatchBaseline: sourceRevisionFacts.dispatchBaseline,
        } : {}),
      }
      : adapterFacts.baseline || { candidateExists: true, containsCandidate: true },
    sourceBaseline: sourceRevision ? pinnedBaseline : null,
    surfaces: { declared: scope, admitted: scope, changed: submittedSurfaces, pending: adapterFacts.surfaces?.pending || [], ...(adapterFacts.surfaces || {}) },
    duplicate,
    requirements: [
      ...(adapterFacts.requirements || []),
      ...(descendantPaths.ok
        ? staleDescendantPaths.length
          ? [{
            code: 'stale_shared_tree_candidate',
            message: `submit: refused ${ticket.ref}; newer shared-tree commits changed this candidate's admitted paths: ${staleDescendantPaths.join(', ')}. Commit and verify a replacement candidate against the current integration tip before submitting.`,
            retryable: true,
          }]
          : []
        : [{
          code: 'shared_tree_candidate_history_unavailable',
          message: `submit: could not inspect newer shared-tree commits for ${ticket.ref}: ${descendantPaths.message}. Preserve the candidate and retry after Git history is available.`,
          retryable: true,
        }]),
      ...(readiness.ok ? [] : [{ code: readiness.reason, message: `submit: refused ${ticket.ref}; ${readiness.message} Request scope only for work this ticket owns. Commit only approved scope; never stash, revert, or include foreign paths.`, retryable: true }]),
    ],
  });
  return { decision, verification, admittedScope: admitted, inheritedPaths, unsubmittedWorkingPaths, gatedPaths, excludedScopePaths: Array.isArray(adapterFacts.excludedScopePaths) ? adapterFacts.excludedScopePaths : [] };
}

// Record verified, committed work as ready for integration and release the
// claim in the same locked step. A held claim establishes ownership. force can
// only let the same submitted candidate owner replace their pending candidate.
function submitTicket(slug?: any, idOrRef?: any, by?: any, opts?: any) {
  opts = opts || {};
  by = String(by || 'agent');
  const submissionComment = opts.submissionComment ? prepareComment(opts.submissionComment) : null;
  if (submissionComment && !submissionComment.ok) throw new Error(`submission comment ${submissionComment.reason}`);
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  return withTicketLock(slug, found.id, () => {
    const t = getTicket(slug, found.id);
    if (!t) return { ok: false, reason: 'not_found' };
    // Review start freezes the candidate: no amendment, no replacement submit.
    const reviewLock = candidateReviewLocked(slug, t, 'submit');
    if (reviewLock) return reviewLock;
    const retryCheckpoint = t.submissionRetry || null;
    const submissionOptions = hydratedSubmissionOptions(opts, retryCheckpoint);
    const commit = String(submissionOptions.commit || '').trim().toLowerCase();
    const sourceRevision = sourceRevisionMetadata(submissionOptions.sourceRevision);
    if (sourceRevision && commit) {
      throw new Error('submit exactly one of commit or source revision');
    }
    const changedSurfaces = changedSurfacesMetadata(submissionOptions.changedSurfaces);
    const reportedProjectCapabilities = projectCapabilityMetadata(submissionOptions.projectCapabilities);
    const projectCapabilities = sourceRevision
      ? Object.freeze({ ...reportedProjectCapabilities, git: projectUsesGit(slug) })
      : Object.freeze({ ...reportedProjectCapabilities });
    if (!sourceRevision && !SUBMISSION_COMMIT_RE.test(commit)) {
      throw new Error(`invalid commit "${submissionOptions.commit}" — pass the verified commit's hex hash (7-64 chars) or a source revision`);
    }
    if (sourceRevision && !changedSurfaces.length) {
      throw new Error('source revision submissions require changed surfaces');
    }
    if (sourceRevision && projectCapabilities.git) {
      throw new Error('source revision submissions require a project outside Git');
    }
    const gitRef = submissionOptions.gitRef != null && String(submissionOptions.gitRef).trim()
      ? String(submissionOptions.gitRef).trim().slice(0, SUBMISSION_GITREF_MAX)
      : null;
    const verify = submissionOptions.verify != null && String(submissionOptions.verify).trim()
      ? String(submissionOptions.verify).trim().slice(0, EXECUTOR_VERIFY_MAX)
      : null;
    const worktree = submissionOptions.worktree != null && String(submissionOptions.worktree).trim()
      ? String(submissionOptions.worktree).trim().slice(0, SUBMISSION_WORKTREE_MAX)
      : null;
    const range = sourceRevision ? null : submissionRangeMetadata(submissionOptions.range, commit);
    const pinnedBaseline = sourceRevisionBaseline(t);
    const resolvedSourceRevisionFacts = sourceRevision
      ? (isSourceRevisionAdapterFacts(submissionOptions.admissionFacts)
        ? submissionOptions.admissionFacts
        : null)
      : submissionOptions.admissionFacts;
    const admissionOptions = sourceRevision
      ? { ...submissionOptions, admissionFacts: resolvedSourceRevisionFacts }
      : submissionOptions;
    const admission = submissionAdmissionDecision(slug, t, by, admissionOptions, sourceRevision, pinnedBaseline, range, verify, changedSurfaces);
    if (!admission.decision.ok) {
      const [primary] = admission.decision.diagnostics;
      const decisionForeignWorkingPaths = admission.decision.outsideAdmittedSurfaces;
      const retry = admission.decision.retryable
        ? submissionRetryCheckpoint(t, {
          at: new Date().toISOString(),
          by,
          candidate: sourceRevision || { source: 'git', value: commit, observedAt: new Date().toISOString() },
          gitRef,
          worktree,
          verify,
          changedSurfaces: sourceRevision ? changedSurfaces : range?.changedPaths || [],
          range,
          unscopedPaths: submissionOptions.unscopedPaths || [],
          projectCapabilities,
          ...(pinnedBaseline ? { baseline: pinnedBaseline } : {}),
          admissionFacts: sourceRevision ? null : admissionOptions.admissionFacts || null,
          diagnostics: admission.decision.diagnostics,
          foreignWorkingPaths: decisionForeignWorkingPaths,
        })
        : null;
      if (retry) putTicket(slug, t);
      const foreignWorkingPaths = retry?.foreignWorkingPaths || decisionForeignWorkingPaths;
      return {
        ok: false,
        reason: primary.code,
        ticket: t,
        message: primary.message,
        failures: admission.decision.diagnostics,
        retryable: admission.decision.retryable,
        ...(retry ? { retry } : {}),
        ...(foreignWorkingPaths.length ? { outside: foreignWorkingPaths, foreignWorkingPaths } : {}),
      };
    }
    const pendingRejections = rejectionHistory(t).filter((entry: any) => entry.preservationState === 'pending');
    if (pendingRejections.length) {
      const rejectionRoot = String(readMeta(slug)?.path || '').trim();
      for (const pendingRejection of pendingRejections) {
        const recovered = preserveRejectedSubmission(slug, t, pendingRejection, rejectionRoot);
        if (!recovered.ok) return recovered;
      }
    }
    const rejectedSubmission = rejectionHistory(t).find((entry: any) => entry && !entry.supersededAt) || null;
    const { admittedScope, verification: submissionVerification, inheritedPaths, unsubmittedWorkingPaths, gatedPaths, excludedScopePaths } = admission;
    const workingPathAdvisory = sharedTreeWorkingPathAdvisory(inheritedPaths, unsubmittedWorkingPaths, excludedScopePaths);
    const submittedAt = new Date().toISOString();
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
      ...(sourceRevision ? { sourceRevision, changedPaths: changedSurfaces, projectCapabilities } : { commit, gitRef: gitRef || submissionGitRef(t) }),
      commentId: comment ? comment.id : null,
      verify,
      verificationResult: submissionVerification.result,
      worktree,
      admittedScope,
      ...(pinnedBaseline ? { baseline: pinnedBaseline } : {}),
      unscopedPaths: gatedPaths,
      ...(rejectedSubmission ? { supersedesRejectedSubmission: rejectedSubmission.commit } : {}),
      ...(inheritedPaths.length ? { inheritedPaths } : {}),
      ...(unsubmittedWorkingPaths.length ? { unsubmittedWorkingPaths } : {}),
      ...(excludedScopePaths.length ? { excludedScopePaths } : {}),
      integratedAt: null,
    }, range || {});
    if (rejectedSubmission) {
      rejectedSubmission.supersededAt = submittedAt;
      rejectedSubmission.supersededBy = sourceRevision
        ? { sourceRevision }
        : { commit, gitRef: t.submission.gitRef };
    }
    const dispatch = dispatchState(t);
    const lifecycle = t.lifecycleAttempt;
    const workingAttempt = lifecycle?.state === 'claimed' ? transitionAttempt(lifecycle, 'start_work') : lifecycle;
    const verifiedAttempt = workingAttempt?.state === 'working' ? transitionAttempt(workingAttempt, 'verify') : workingAttempt;
    const submittedAttempt = verifiedAttempt?.state === 'verified' ? transitionAttempt(verifiedAttempt, 'submit') : verifiedAttempt;
    const lifecycleDiagnostic = submittedAttempt ? attemptDiagnostic(submittedAttempt) : null;
    if (lifecycleDiagnostic) return { ok: false, reason: lifecycleDiagnostic.code, ticket: t, message: lifecycleDiagnostic.message };
    if (submittedAttempt) recordLifecycleAttempt(t, submittedAttempt);
    const previousStatus = t.status;
    t.claim = null;
    setDispatchTerminal(t, 'submitted', opts.source || 'cli', { failureShape: 'unknown' });
    t.dispatchNonce = null;
    t.dispatchExecutor = null;
    t.status = 'doing'; // ready-for-integration parks in doing, never done
    if (t.status !== previousStatus) t.statusTransition = { from: previousStatus, to: t.status, at: submittedAt };
    if (dispatch) stampDispatchEvent(t, opts.source || 'cli', submittedAt);
    else {
      t.lastEventType = 'status';
      t.lastEventSource = opts.source ? String(opts.source) : 'cli';
      t.updatedAt = new Date().toISOString();
    }
    putTicket(slug, t);
    if (opts.sessionId) unregisterClaim(opts.sessionId, slug, t.id);
    queueEventNotification(slug, t, t.lastEventType, t.lastEventSource);
    if (comment) queueEventNotification(slug, t, 'comment', comment.source, { commentBody: comment.body });
    const advisories = [(submissionComment as any)?.advisory, workingPathAdvisory].filter(Boolean);
    return { ok: true, ticket: t, comment, ...(advisories.length ? { advisory: advisories.join(' ') } : {}) };
  });
}

function workingTreeVerification(ticket: any, candidate: any) {
  const requirement = pinnedVerificationRequirement(ticket);
  if (!requirement.command) {
    return {
      ok: false,
      reason: 'working_tree_verification_capture_required',
      message: `${ticket.ref} working-tree delivery requires a command verifier and a completed verify-capture against the final working-tree state.`,
    };
  }
  const verification = commandVerificationResult(requirement, requirement.command, recordedVerificationCaptures(ticket), ticket.ref, candidate, String(ticket.dispatchNonce || ''), captureWaiverOptions(ticket));
  if (!verification.diagnostic) return { ok: true, verification: verification.result };
  return { ok: false, reason: verification.diagnostic.code, message: verification.diagnostic.message, verification: verification.result };
}

function normalizedReplacementEvidence(replacements?: any) {
  const entries = Array.isArray(replacements) ? replacements : [];
  const evidence = new Map<string, { path: string; reviewedBy: string; reason: string }>();
  for (const entry of entries) {
    const path = String(entry?.path || '').trim().replace(/\\/g, '/');
    const reviewedBy = String(entry?.reviewedBy || '').trim();
    const reason = String(entry?.reason || '').trim();
    if (!path || !reviewedBy || !reason) {
      throw new Error('each reviewed replacement requires path, reviewedBy, and reason');
    }
    if (evidence.has(path)) throw new Error(`duplicate reviewed replacement for ${path}`);
    evidence.set(path, { path, reviewedBy, reason });
  }
  return evidence;
}

function submissionChangedPaths(repo: string, submission: any) {
  if (Array.isArray(submission?.changedPaths) && submission.changedPaths.length) {
    return submission.changedPaths.map((entry: any) => String(entry).trim().replace(/\\/g, '/')).filter(Boolean);
  }
  return integrationGit(repo, ['diff', '--name-only', submission.base, submission.commit]).split(/\r?\n/).filter(Boolean);
}

function pathsWithDifferentContent(repo: string, sourceCommit: string, deliveredHead: string, paths: string[]) {
  const divergent: string[] = [];
  for (const file of paths) {
    try {
      integrationGit(repo, ['diff', '--quiet', sourceCommit, deliveredHead, '--', file]);
    } catch (error: any) {
      if (error?.status === 1) divergent.push(file);
      else throw error;
    }
  }
  return divergent;
}

function deliveredCommitPaths(repo: string, deliveredCommit: string) {
  const facts = integrationGit(repo, ['rev-list', '--parents', '-n', '1', deliveredCommit]).split(/\s+/).filter(Boolean);
  if (!facts.length || facts[0].toLowerCase() !== deliveredCommit) throw new Error('delivery commit facts are unavailable');
  const firstParent = facts[1];
  const args = firstParent
    ? ['diff', '--name-only', firstParent, deliveredCommit]
    : ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', deliveredCommit];
  return integrationGit(repo, args).split(/\r?\n/).filter(Boolean);
}

function completedRepairDelivery(repo: string, repair: any) {
  const delivery = repair.completion?.delivery;
  const commit = String(delivery?.commit || '').trim();
  const resultingHead = String(delivery?.integrationRevision?.value || '').trim();
  if (!SUBMISSION_COMMIT_RE.test(commit) || !SUBMISSION_COMMIT_RE.test(resultingHead) || !recordedReviewPass(repair)) return null;
  try {
    const deliveredCommit = integrationGit(repo, ['rev-parse', '--verify', `${commit}^{commit}`]).toLowerCase();
    const deliveredHead = integrationGit(repo, ['rev-parse', '--verify', `${resultingHead}^{commit}`]).toLowerCase();
    integrationGit(repo, ['merge-base', '--is-ancestor', deliveredCommit, deliveredHead]);
    return {
      commit: deliveredCommit,
      resultingHead: deliveredHead,
      deliveredAt: repair.completion.at || null,
      deliveredFiles: deliveredCommitPaths(repo, deliveredCommit),
    };
  } catch (_) {
    return null;
  }
}

function integratedRepairTicket(slug: any, source: any, repairRef: any) {
  const repair = getTicket(slug, repairRef);
  if (!repair) return { ok: false, reason: 'repair_not_found', message: `No repair ticket ${repairRef}.` };
  if (repair.id === source.id) return { ok: false, reason: 'repair_self_reference', message: `${source.ref} cannot supersede its own submission.` };
  const integration = repair.submission?.integration;
  if (repair.status === 'done' && repair.submission?.integratedAt && integration?.resultingHead && ['delivered', 'verified'].includes(integration.outcome)) {
    return { ok: true, repair, integration };
  }
  const repo = readMeta(slug)?.path;
  const delivery = repo && repair.status === 'done' ? completedRepairDelivery(repo, repair) : null;
  if (delivery) return { ok: true, repair, integration: Object.assign({ outcome: 'delivered' }, delivery) };
  return {
    ok: false,
    reason: 'repair_not_integrated',
    message: `${repair.ref} must be done with a reviewed recorded delivery before it can supersede ${source.ref}. Integrate and close ${repair.ref} first.`,
  };
}

function closeSubmissionAsSuperseded(slug?: any, idOrRef?: any, opts?: any) {
  opts = opts || {};
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  const by = String(opts.by || '').trim();
  const repairRef = String(opts.supersededBy || '').trim();
  const reason = String(opts.reason || '').trim();
  if (!by) return { ok: false, reason: 'identity_required', message: 'Submission supersession requires a control-plane identity.' };
  if (!repairRef) return { ok: false, reason: 'repair_required', message: `${found.ref} needs supersededBy: the later integrated repair ticket ref.` };
  if (!reason) return { ok: false, reason: 'evidence_required', message: `${found.ref} needs a concise evidence record explaining why the repair range replaces this submission.` };
  let replacements: Map<string, { path: string; reviewedBy: string; reason: string }>;
  try {
    replacements = normalizedReplacementEvidence(opts.reviewedReplacements);
  } catch (error: any) {
    return { ok: false, reason: 'invalid_replacements', message: String(error?.message || error) };
  }
  return withTicketLock(slug, found.id, () => {
    const source = getTicket(slug, found.id);
    if (!source) return { ok: false, reason: 'not_found' };
    const existing = source.submission?.supersededBy;
    if (existing && source.status === 'done') {
      if (String(existing.ref || '').toUpperCase() === repairRef.toUpperCase()) return { ok: true, idempotent: true, ticket: source, supersededBy: existing };
      return { ok: false, reason: 'already_superseded', ticket: source, message: `${source.ref} was already superseded by ${existing.ref}.` };
    }
    if (!pendingSubmission(source)) {
      return { ok: false, reason: 'submission_required', ticket: source, message: `${source.ref} has no pending submission to supersede.` };
    }
    // A rejected candidate is the one binding a repair may replace; any other
    // bound candidate is still under review and cannot be superseded away.
    const candidateReview = candidateReviewRelation(slug, source);
    if (candidateReview && reviewRelationOutcome(candidateReview) !== 'rejected') {
      return candidateReviewLocked(slug, source, 'supersede');
    }
    const repaired = integratedRepairTicket(slug, source, repairRef);
    if (!repaired.ok) return Object.assign({ ticket: source }, repaired);
    const repo = readMeta(slug)?.path;
    if (!repo) return { ok: false, reason: 'project_unavailable', ticket: source };
    let changedPaths: string[];
    const contentCommit = String(repaired.integration.contentCommit || repaired.integration.resultingHead || '').trim();
    try {
      integrationGit(repo, ['rev-parse', '--verify', `${source.submission.commit}^{commit}`]);
      integrationGit(repo, ['rev-parse', '--verify', `${contentCommit}^{commit}`]);
      changedPaths = submissionChangedPaths(repo, source.submission);
    } catch (error: any) {
      return {
        ok: false,
        reason: 'lineage_unavailable',
        ticket: source,
        message: `${source.ref} supersession refused because its submitted range or ${repaired.repair.ref}'s delivered head cannot be inspected: ${integrationGitError(error)}`,
      };
    }
    const deliveredFiles = Array.isArray(repaired.integration.deliveredFiles)
      ? repaired.integration.deliveredFiles.map((entry: any) => String(entry).trim().replace(/\\/g, '/')).filter(Boolean)
      : [];
    const delivered = new Set(deliveredFiles);
    const missingPaths = changedPaths.filter((file) => !delivered.has(file));
    const unreviewedMissingPaths = missingPaths.filter((file) => !replacements.has(file));
    if (unreviewedMissingPaths.length) {
      return {
        ok: false,
        reason: 'lineage_paths_missing',
        ticket: source,
        missingPaths: unreviewedMissingPaths,
        message: `${source.ref} supersession refused: ${repaired.repair.ref}'s recorded delivery omits submitted paths without reviewed retirement evidence: ${unreviewedMissingPaths.join(', ')}. Supply reviewedReplacements entries with path, reviewedBy, and reason for every intentionally retired path, or integrate a repair that delivers the full path lineage.`,
      };
    }
    let divergentPaths: string[];
    try {
      divergentPaths = pathsWithDifferentContent(repo, source.submission.commit, contentCommit, changedPaths);
    } catch (error: any) {
      return {
        ok: false,
        reason: 'lineage_unavailable',
        ticket: source,
        message: `${source.ref} supersession refused while comparing delivered content: ${integrationGitError(error)}`,
      };
    }
    const unreviewed = divergentPaths.filter((file) => !replacements.has(file));
    if (unreviewed.length) {
      return {
        ok: false,
        reason: 'lineage_content_diverged',
        ticket: source,
        divergentPaths: unreviewed,
        message: `${source.ref} supersession refused: delivered content differs for ${unreviewed.join(', ')}. Supply reviewedReplacements entries with path, reviewedBy, and reason for every intentional replacement.`,
      };
    }
    const now = new Date().toISOString();
    const reviewedReplacementPaths = new Set(missingPaths.concat(divergentPaths));
    const reviewedReplacements = changedPaths
      .filter((file) => reviewedReplacementPaths.has(file))
      .map((file) => replacements.get(file)!);
    const supersededBy = {
      ref: repaired.repair.ref,
      commit: repaired.repair.submission?.commit || repaired.integration.commit,
      resultingHead: repaired.integration.resultingHead,
      deliveredAt: repaired.integration.deliveredAt || repaired.repair.submission?.integratedAt,
      closedAt: now,
      changedPaths,
      reviewedReplacements,
      reason,
    };
    const commentPreparation = prepareComment({ by, body: reason, kind: 'comment', source: opts.source || 'control-plane-supersession' });
    if (!commentPreparation.ok) throw new Error(`supersession comment ${commentPreparation.reason}`);
    const comment = createComment(commentPreparation, now);
    if (!Array.isArray(source.comments)) source.comments = [];
    source.comments.push(comment);
    source.claim = null;
    source.submission = Object.assign({}, source.submission, {
      integratedAt: now,
      supersededBy,
      integration: Object.assign({}, source.submission.integration || {}, { outcome: 'superseded', supersededAt: now, supersededBy }),
    });
    const previousStatus = source.status;
    source.status = 'done';
    source.statusTransition = { from: previousStatus, to: 'done', at: now };
    source.completion = {
      key: [source.id, now, by, 'done'].join(':'),
      by,
      state: 'done',
      claimAt: null,
      at: now,
      commentId: comment.id,
      authority: 'control-plane',
      purpose: 'submission-supersession',
      supersededBy,
    };
    setDispatchTerminal(source, 'done', opts.source || 'control-plane-supersession', { failureShape: 'superseded_submission' });
    source.dispatchNonce = null;
    source.dispatchExecutor = null;
    stampDispatchEvent(source, opts.source || 'control-plane-supersession', now);
    putTicket(slug, source);
    queueEventNotification(slug, source, source.lastEventType, source.lastEventSource);
    queueEventNotification(slug, source, 'comment', comment.source, { commentBody: comment.body });
    return { ok: true, ticket: source, supersededBy, comment };
  });
}

// The limits live here and the MCP rework schema reads them through the store, so the
// advertised maxLength and the enforced one cannot drift. The refusal names the field,
// its actual length, and the limit: "exceeds its maximum length" alone sent SQ-39's
// orchestrator guessing which of two fields was over and by how much (SQ-463).
function rejectionLengthFailure(operation: string, review: string, reason: string): string | null {
  const over = review.length > REJECTION_REVIEW_MAX
    ? { field: 'review', length: review.length, max: REJECTION_REVIEW_MAX }
    : reason.length > REJECTION_REASON_MAX
      ? { field: 'reason', length: reason.length, max: REJECTION_REASON_MAX }
      : null;
  if (!over) return null;
  return `${operation}: ${over.field} is ${over.length} characters, over its ${over.max}-character limit `
    + `(review max ${REJECTION_REVIEW_MAX}, reason max ${REJECTION_REASON_MAX}). `
    + `Post the long evidence as a ticket comment and pass a short ${over.field} that names that comment's id.`;
}

// Rework and clear are owner-only against an unbound candidate whose claim already ended, so the
// one useful thing a refusal can say is which by would have worked. Reusing the release wording here
// ("has no claim to release") hid that, and the CLI help pointed at the reviewer, which is exactly
// the id that refuses (SQ-463). The owner check itself is unchanged.
const CANDIDATE_OWNER_OPERATIONS: Record<string, { verb: string; next: string }> = {
  rework: { verb: 'reject an unbound candidate', next: 'Retry rework with by:"{owner}", then dispatch the repair.' },
  clear: { verb: 'clear a pending submission', next: 'Retry the clear with by:"{owner}", or use rework with by:"{owner}" to bounce an unbound candidate for repair.' },
  reject: { verb: 'reject an unbound candidate', next: 'Retry the rejection with by:"{owner}", then dispatch the repair.' },
};

function candidateOwnerRefusal(ref: string, operation: string, owner: string): string | null {
  const shape = CANDIDATE_OWNER_OPERATIONS[operation];
  if (!shape) return null;
  return `${operation} on ${ref} refused: only the candidate owner may ${shape.verb}; its submission belongs to "${owner}". ${shape.next.split('{owner}').join(owner)}`;
}

function submissionOwnershipFailure(ticket: any, by: string, opts?: any) {
  opts = opts || {};
  const operation = String(opts.operation || '');
  if (ticket.status === 'done') return { ok: false, reason: 'done', ticket };
  const held = ticket.claim;
  const claimOwner = String(held?.by || '').trim();
  const submissionOwner = String(ticket.submission?.by || '').trim();
  const owner = claimOwner || submissionOwner;
  if (!owner) {
    return {
      ok: false,
      reason: 'not_claimed',
      ticket,
      ...(ticket.claimRelease ? { claimRelease: ticket.claimRelease, message: autoReleasedClaimMessage(ticket.ref, ticket.claimRelease) } : { message: `${ticket.ref} has no claim to release.` }),
    };
  }
  if (owner !== by) {
    const ownerRefusal = !claimOwner ? candidateOwnerRefusal(ticket.ref, operation, submissionOwner) : null;
    return {
      ok: false,
      reason: 'not_owner',
      ticket,
      ...(held ? { claim: held } : {}),
      ...(submissionOwner ? { candidateOwner: submissionOwner } : {}),
      ...(!claimOwner
        ? { message: ownerRefusal || `${ticket.ref} has no claim to release. Its pending submission belongs to "${submissionOwner}".` }
        : {}),
    };
  }
  if (!claimOwner && opts.allowSubmittedOwner !== true) {
    return {
      ok: false,
      reason: 'not_claimed',
      ticket,
      ...(ticket.claimRelease ? { claimRelease: ticket.claimRelease, message: autoReleasedClaimMessage(ticket.ref, ticket.claimRelease) } : { message: `${ticket.ref} has no claim to release.` }),
    };
  }
  return null;
}

function recordSubmissionRejection(slug?: any, idOrRef?: any, opts?: any) {
  opts = opts || {};
  const by = String(opts.by || '').trim();
  const review = String(opts.review || '').trim();
  const reason = String(opts.reason || '').trim();
  const commit = String(opts.commit || '').trim().toLowerCase();
  const root = String(opts.root || '').trim();
  if (!by || !review || !reason || !SUBMISSION_COMMIT_RE.test(commit) || !root) {
    throw new Error('rejected submission requires by, review, reason, commit, and worktree root');
  }
  const lengthFailure = rejectionLengthFailure('rejected submission', review, reason);
  if (lengthFailure) throw new Error(lengthFailure);
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  return withTicketLock(slug, found.id, () => {
    const ticket = getTicket(slug, found.id);
    if (!ticket) return { ok: false, reason: 'not_found' };
    // Ahead of the ownership check on purpose: every caller label — the
    // submitter, a reviewer, a fresh repair identity — gets the same refusal, so
    // no label reads as authority to reject a candidate that is under review.
    const reviewLock = candidateReviewLocked(slug, ticket, 'reject submission');
    if (reviewLock) return reviewLock;
    if (ticket.status === 'done') return { ok: false, reason: 'done', ticket };
    const ownershipFailure = submissionOwnershipFailure(ticket, by, { allowSubmittedOwner: true, operation: 'reject' });
    if (ownershipFailure) return ownershipFailure;
    const history = rejectionHistory(ticket);
    const existing = history.find((entry: any) => entry.validation === true && entry.commit === commit && entry.reason === reason && entry.review === review);
    if (existing) {
      if (existing.preservationState !== 'pending') return { ok: true, ticket, rejected: existing };
      return preservePendingRejection(slug, ticket, existing, root);
    }
    const rejected = {
      commit,
      rejectedAt: new Date().toISOString(),
      rejectedBy: by,
      review,
      reason,
      quarantineRef: rejectionQuarantineRef(ticket, history.length + 1),
      validation: true,
      rejectionKind: 'validation',
      preservationState: 'pending',
      source: opts.source || 'mcp',
    };
    if (!Array.isArray(ticket.rejectedSubmissions)) ticket.rejectedSubmissions = [];
    ticket.rejectedSubmissions.push(rejected);
    ticket.updatedAt = rejected.rejectedAt;
    putTicketTransaction(slug, ticket);
    const preserved = preservePendingRejection(slug, ticket, rejected, root);
    if (!preserved.ok) {
      ticket.rejectedSubmissions = ticket.rejectedSubmissions.filter((entry: any) => entry !== rejected);
      if (!ticket.rejectedSubmissions.length) delete ticket.rejectedSubmissions;
      try { putTicketTransaction(slug, ticket); } catch (_: any) { return preserved; }
      return Object.assign({}, preserved, { ticket });
    }
    queueEventNotification(slug, ticket, 'status', rejected.source);
    return preserved;
  });
}

// reviewRef is accepted for compatibility with callers written against the
// removed privileged route and is deliberately never read: MCP and CLI hand the
// store nothing but caller-supplied JSON, so no argument here can prove an
// external release principal.
function reworkSubmission(slug?: any, idOrRef?: any, opts?: any) {
  opts = opts || {};
  const by = String(opts.by || '').trim();
  const review = String(opts.review || '').trim();
  const reason = String(opts.reason || '').trim();
  if (!by) throw new Error('rework requires by: the candidate owner (submission.by), not the reviewer');
  if (!review) throw new Error('rework: "review" is required.');
  if (!reason) throw new Error('rework requires the review rejection reason');
  const lengthFailure = rejectionLengthFailure('rework', review, reason);
  if (lengthFailure) throw new Error(lengthFailure);
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  return withTicketLock(slug, found.id, () => {
    const ticket = getTicket(slug, found.id);
    if (!ticket) return { ok: false, reason: 'not_found' };
    // Before the retry checkpoint, the rejection history, and preservation, so a
    // bound candidate leaves this call with nothing written on either half.
    const reviewLock = candidateReviewLocked(slug, ticket, 'rework');
    if (reviewLock) return reviewLock;
    const retryCheckpoint = ticket.submissionRetry || null;
    if (!pendingSubmission(ticket) && !retryCheckpoint) {
      return { ok: false, reason: 'submission_required', ticket, message: `${ticket.ref} has no pending submission or retry candidate to reject for rework.` };
    }
    const ownershipFailure = submissionOwnershipFailure(ticket, by, { allowSubmittedOwner: true, operation: 'rework' });
    if (ownershipFailure) return ownershipFailure;
    const history = rejectionHistory(ticket);
    const source = opts.source || 'cli';
    const root = String(readMeta(slug)?.path || '').trim();
    if (retryCheckpoint && !pendingSubmission(ticket)) {
      const candidate = retryCheckpoint.candidate;
      const rejectedCandidate = candidate.source === 'git'
        ? {
          commit: candidate.value,
          gitRef: retryCheckpoint.gitRef,
          worktree: retryCheckpoint.worktree,
          verify: retryCheckpoint.verify,
          changedPaths: retryCheckpoint.changedSurfaces,
          ...(retryCheckpoint.range || {}),
        }
        : {
          sourceRevision: candidate,
          changedPaths: retryCheckpoint.changedSurfaces,
          projectCapabilities: retryCheckpoint.projectCapabilities,
          verify: retryCheckpoint.verify,
        };
      const rejected = Object.assign({}, rejectedCandidate, {
        rejectedAt: new Date().toISOString(),
        rejectedBy: by,
        review,
        reason,
        ...(candidate.source === 'git'
          ? { quarantineRef: rejectionQuarantineRef(ticket, history.length + 1) }
          : {}),
        rejectionKind: 'rework',
        preservationState: 'pending',
        previousStatus: ticket.status,
        source,
      });
      if (!Array.isArray(ticket.rejectedSubmissions)) ticket.rejectedSubmissions = [];
      ticket.rejectedSubmissions.push(rejected);
      ticket.updatedAt = rejected.rejectedAt;
      putTicketTransaction(slug, ticket);
      const preserved = preserveRejectedSubmission(slug, ticket, rejected, root);
      if (!preserved.ok) return preserved;
      delete ticket.submissionRetry;
      putTicketTransaction(slug, ticket);
      queueEventNotification(slug, ticket, ticket.lastEventType, ticket.lastEventSource);
      return { ok: true, ticket, rejected };
    }
    const pendingRejection = history.find((entry: any) => entry.rejectionKind === 'rework'
      && entry.preservationState === 'pending'
      && rejectedSubmissionMatches(ticket.submission, entry));
    if (pendingRejection) {
      const recovered = preserveRejectedSubmission(slug, ticket, pendingRejection, root);
      if (recovered.ok) queueEventNotification(slug, ticket, ticket.lastEventType, ticket.lastEventSource);
      return recovered;
    }
    const rejected = Object.assign({}, ticket.submission, {
      rejectedAt: new Date().toISOString(),
      rejectedBy: by,
      review,
      reason,
      ...(ticket.submission.sourceRevision
        ? {}
        : { quarantineRef: rejectionQuarantineRef(ticket, history.length + 1) }),
      rejectionKind: 'rework',
      preservationState: 'pending',
      previousStatus: ticket.status,
      source,
    });
    if (!Array.isArray(ticket.rejectedSubmissions)) ticket.rejectedSubmissions = [];
    ticket.rejectedSubmissions.push(rejected);
    ticket.updatedAt = rejected.rejectedAt;
    putTicketTransaction(slug, ticket);
    const preserved = preserveRejectedSubmission(slug, ticket, rejected, root);
    if (!preserved.ok) {
      ticket.rejectedSubmissions = ticket.rejectedSubmissions.filter((entry: any) => entry !== rejected);
      if (!ticket.rejectedSubmissions.length) delete ticket.rejectedSubmissions;
      try { putTicketTransaction(slug, ticket); } catch (_: any) { return preserved; }
      return Object.assign({}, preserved, {
        ticket,
        message: `rework: refused ${ticket.ref}; ${preserved.message || preserved.reason}`,
      });
    }
    queueEventNotification(slug, ticket, ticket.lastEventType, ticket.lastEventSource);
    return preserved;
  });
}

function clearSubmission(slug?: any, idOrRef?: any, opts?: any) {
  opts = opts || {};
  const by = String(opts.by || '').trim();
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  return withTicketLock(slug, found.id, () => {
    const ticket = getTicket(slug, found.id);
    if (!ticket) return { ok: false, reason: 'not_found' };
    if (!ticket.submission) return { ok: false, reason: 'no_submission', ticket };
    const reviewLock = candidateReviewLocked(slug, ticket, 'clear submission');
    if (reviewLock) return reviewLock;
    const ownershipFailure = submissionOwnershipFailure(ticket, by, { allowSubmittedOwner: true, operation: 'clear' });
    if (ownershipFailure) return ownershipFailure;
    const cleared = ticket.submission;
    const previousStatus = ticket.status;
    const now = new Date().toISOString();
    ticket.submission = null;
    if (opts.status) ticket.status = coerceStatus(opts.status, ticket.status);
    if (ticket.status !== previousStatus) ticket.statusTransition = { from: previousStatus, to: ticket.status, at: now };
    appendReworkEvent(ticket, 'submission_cleared', {
      at: now,
      source: opts.source || 'cli',
      fromStatus: previousStatus,
      toStatus: ticket.status,
    });
    ticket.lastEventType = 'status';
    ticket.lastEventSource = opts.source ? String(opts.source) : 'cli';
    ticket.updatedAt = now;
    putTicket(slug, ticket);
    queueEventNotification(slug, ticket, ticket.lastEventType, ticket.lastEventSource);
    return { ok: true, ticket, cleared };
  });
}

function submissionIncludesCandidate(submission: any, candidate: any) {
  const commit = String(candidate?.commit || '').trim().toLowerCase();
  if (!commit) return false;
  return [submission?.commit, ...(Array.isArray(submission?.commits) ? submission.commits : [])]
    .map((entry) => String(entry || '').trim().toLowerCase())
    .includes(commit);
}

function submissionWasRecordedAfter(sibling: any, participant: any) {
  const siblingAt = String(sibling?.submission?.at || '').trim();
  const participantAt = String(participant?.submission?.at || '').trim();
  return Boolean(siblingAt && participantAt) && siblingAt >= participantAt;
}

function waveScopeConflicts(slug: any, tickets: any[]) {
  const participantRefs = new Set(tickets.map((ticket) => ticket.ref));
  const boardTickets = listTickets(slug);
  const conflicts: any[] = [];
  for (const participant of tickets) {
    const participantChanges = scopedPaths(participant.submission?.changedPaths);
    for (const sibling of boardTickets) {
      if (sibling.archived || sibling.status === 'done' || participantRefs.has(sibling.ref) || !pendingCandidateBlocksWave(slug, sibling, boardTickets)) continue;
      if (!submissionWasRecordedAfter(sibling, participant)) continue;
      if (submissionIncludesCandidate(participant.submission, sibling.submission) || submissionIncludesCandidate(sibling.submission, participant.submission)) continue;
      const siblingDeclaredScope = scopedPaths(sibling.files);
      const surfaces = participantChanges.filter((surface: string) => isInScope(surface, siblingDeclaredScope)
        || siblingDeclaredScope.some((siblingSurface: string) => isInScope(siblingSurface, [surface])));
      if (surfaces.length) conflicts.push({ participant: participant.ref, sibling: sibling.ref, surfaces });
    }
  }
  return conflicts;
}

function omittedPendingSubmissionOverlaps(slug: any, tickets: any[]) {
  if (tickets.length !== 1) return [];
  const [participant] = tickets;
  const participantScope = scopedPaths(participant.files);
  const boardTickets = listTickets(slug);
  return boardTickets
    .filter((sibling: any) => sibling.ref !== participant.ref && !sibling.archived && sibling.status !== 'done' && pendingCandidateBlocksWave(slug, sibling, boardTickets))
    .map((sibling: any): { ref: string; surfaces: string[] } | null => {
      const surfaces = scopedPaths(sibling.submission?.changedPaths).filter((surface: string) => isInScope(surface, participantScope)
        || participantScope.some((participantSurface: string) => isInScope(participantSurface, [surface])));
      return surfaces.length ? { ref: sibling.ref, surfaces } : null;
    })
    .filter((overlap: { ref: string; surfaces: string[] } | null): overlap is { ref: string; surfaces: string[] } => overlap !== null);
}

function verificationRequirementIdentity(requirement: any) {
  return JSON.stringify({ kind: requirement.kind, command: requirement.command || null, evidenceContract: requirement.evidenceContract, artifact: requirement.artifact || null });
}

// One distinct verifier in a wave gate and the participants that pin it.
type WaveVerifierComponent = { requirement: any; participants: string[] };

// Declared rather than inferred: an inferred union of the object literals below
// widens `components` to optional on the ok:true branch, so `ok` alone would not
// narrow it to a defined array for the callers that iterate it.
type WaveVerificationRequirement =
  | { ok: true; requirement: any; components: WaveVerifierComponent[] }
  | { ok: false; reason: 'wave_verification_required' | 'wave_verifier_mismatch'; message: string };

/*
 * SQ-436: overlapping candidates must assemble together (candidate_overlap), so the
 * wave gate cannot also demand one identical verifier, or two correct targeted
 * commands deadlock: the singleton is refused for overlap and the joint wave for the
 * mismatch. When every participant pins a runnable command, the gate is their union,
 * each distinct command once, in participant order. Only evidence the board cannot
 * run (manual, attestation, review, document) must still match across the wave,
 * because it is checked against one supplied record. The returned components are the
 * commands to run; a single component keeps the gate exactly as it always was.
 */
function waveVerificationRequirement(tickets: any[]): WaveVerificationRequirement {
  const pinned: Array<{ ref: string; requirement: any }> = tickets.map((ticket) => ({ ref: ticket.ref, requirement: pinnedVerificationRequirement(ticket) }));
  const first = pinned[0]?.requirement;
  if (!first) return { ok: false, reason: 'wave_verification_required', message: 'Wave assembly requires a pinned project verification requirement.' };
  const identity = verificationRequirementIdentity(first);
  if (pinned.every((entry) => verificationRequirementIdentity(entry.requirement) === identity)) {
    return { ok: true, requirement: first, components: [{ requirement: first, participants: pinned.map((entry) => entry.ref) }] };
  }
  const commandless = pinned.filter((entry) => !String(entry.requirement.command || '').trim());
  if (commandless.length) {
    const named = commandless.map((entry) => `${entry.ref} pins ${entry.requirement.kind} evidence with no runnable command`).join('; ');
    return {
      ok: false,
      reason: 'wave_verifier_mismatch',
      message: `Wave assembly cannot form one gate for these participants: ${named}, and the other participants pin a different verifier. A wave runs every participant's pinned command in sequence, so differing commands never block it, but evidence the board cannot run must be identical across the wave. Re-pin each listed participant to a runnable command with update({ref, verify:"<runnable command>", verifyKind:"command"}) (verifyKind is required, or a manual pin stays manual); a pending candidate is re-pinned in place, with no rework or redispatch, and the next gate runs the new command. Then assemble the same refs again. Do not split overlapping candidates to get around this: candidate_overlap requires them in one wave.`,
    };
  }
  const components: WaveVerifierComponent[] = [];
  for (const entry of pinned) {
    const command = String(entry.requirement.command).trim();
    const existing = components.find((component) => String(component.requirement.command).trim() === command);
    if (existing) existing.participants.push(entry.ref);
    else components.push({ requirement: entry.requirement, participants: [entry.ref] });
  }
  const [only] = components;
  if (components.length === 1 && only) return { ok: true, requirement: only.requirement, components };
  const union = Object.freeze({
    kind: 'command',
    command: components.map((component) => String(component.requirement.command).trim()).join(' && '),
    evidenceContract: `each of ${components.length} distinct participant verifiers passes, run in sequence`,
  });
  return { ok: true, requirement: union, components };
}

/*
 * SQ-436: run a wave's distinct participant verifiers in sequence and fold them into
 * one gate result. The first verifier that is not accepted stops the run and its
 * result becomes the gate's, so timeout and missing-toolchain handling see the real
 * failing command; its evidence names the participants whose verifier failed and how
 * many were left unrun. `run` executes one component and returns its result.
 */
function sequencedWaveVerification(components: WaveVerifierComponent[], run: (component: WaveVerifierComponent, index: number) => any) {
  const results: any[] = [];
  for (const [index, component] of components.entries()) {
    const result = run(component, index);
    const summary = Object.freeze({
      participants: component.participants.slice(),
      command: result?.command || component.requirement.command || null,
      status: result?.status || null,
      evidence: String(result?.evidence || ''),
      logPath: result?.logPath || null,
      exitCode: result?.exitCode ?? null,
      durationMs: result?.durationMs ?? null,
    });
    results.push(summary);
    if (!verificationAccepted(result)) {
      const unrun = components.length - index - 1;
      return Object.freeze(Object.assign({}, result, {
        evidence: `Wave gate verifier ${index + 1} of ${components.length}, pinned by ${component.participants.join(', ')}, returned ${result?.status}${unrun ? `; ${unrun} later participant verifier${unrun === 1 ? ' was' : 's were'} not run` : ''}. ${String(result?.evidence || '').trim()}`.trim(),
        components: Object.freeze(results.slice()),
      }));
    }
  }
  const last = results[results.length - 1];
  // Every component was accepted. Report the weakest accepted status (an artifact
  // participant yields attestation) rather than claiming a command passed.
  const status = results.find((entry) => entry.status !== 'passed')?.status || 'passed';
  return Object.freeze({
    kind: 'command',
    status,
    command: results.map((entry) => entry.command).join(' && '),
    evidence: `Wave gate ran ${results.length} distinct participant verifiers in sequence and every one was accepted: ${results.map((entry) => `${entry.participants.join(', ')}: ${entry.command} (${entry.status})`).join('; ')}.`,
    logPath: last?.logPath || null,
    exitCode: 0,
    durationMs: results.reduce((total, entry) => total + (Number(entry.durationMs) || 0), 0),
    components: Object.freeze(results.slice()),
  });
}

/*
 * SQ-436: a wave delivered onto the merged tree runs the same union its assembled
 * gate ran. Before this, local delivery verified with the first participant's
 * verifier only, so a second participant's targeted command never ran on the
 * merged result. Each distinct command runs through its owning participant, so it
 * keeps that ticket's evidence directory and artifact handling.
 */
function verifyDeliveredWave(slug: any, tickets: any[], opts?: any) {
  const [first] = tickets;
  const requirement = waveVerificationRequirement(tickets);
  if (!requirement.ok || requirement.components.length < 2) return verifyDeliveredSubmission(slug, first, opts);
  if (opts?.skipVerify === true) return skippedVerification(requirement.requirement, opts.verificationWaiver);
  const owners = new Map(tickets.map((ticket) => [ticket.ref, ticket]));
  return sequencedWaveVerification(requirement.components, (component) => verifyDeliveredSubmission(slug, owners.get(component.participants[0]) || first, opts));
}

/*
 * SQ-495: the wave gate verifies the assembled wave, so it needs a tree that IS the
 * assembled wave: the reported baseline plus every participant's pinned candidate.
 * Before this, a multi-participant gate ran in the board's shared checkout at whatever
 * HEAD it was on, which contained no participant commit (a verifier could not find its
 * own participant's new test file, or ran without a sibling's change to the same file)
 * and could sit on a stale local branch the reported baseline had moved past. A
 * singleton gate ran in the candidate's own worktree, on its dispatch base, so it never
 * saw the target's newer fixes. This builds a detached scratch worktree at the baseline,
 * merges each participant in order (exactly as PR delivery builds the wave branch),
 * provisions configured dependency paths and setup, and reports the tree it built so
 * the gate can record what it tested. The caller always runs cleanup.
 *
 * Returns { ok: true, cwd: null } when the wave is not Git-backed: there is no tree to
 * assemble, and the gate keeps its project-defined working directory.
 */
type WaveGateTree =
  | { ok: true; cwd: string | null; tree: any; cleanup: () => void }
  | { ok: false; reason: string; message: string; conflictedPaths?: string[]; participant?: string };

// `git cherry HEAD <commit>` lists the candidate's commits missing from HEAD, marking
// each "-" when an equivalent patch is already there. No "+" line means nothing of
// the candidate is left to merge. Any git failure answers false, so the merge runs.
function candidatePatchesLanded(worktree: string, commit: string) {
  try {
    const lines = integrationGit(worktree, ['cherry', 'HEAD', commit]).split(/\r?\n/).filter(Boolean);
    return !lines.some((line: string) => line.startsWith('+'));
  } catch (_) {
    return false;
  }
}

function assembledWaveGateTree(slug: any, tickets: any[], baseline: any, waveId: string, setupTimeoutMs: number): WaveGateTree {
  const noTree = { ok: true as const, cwd: null, tree: null, cleanup: () => {} };
  const baselineCommit = baseline?.revision?.source === 'git' ? String(baseline.revision.value || '').trim() : '';
  if (!baselineCommit || tickets.some((ticket) => !submissionUsesGit(ticket))) return noTree;
  const repo = String(readMeta(slug)?.path || '').trim();
  if (!repo) return noTree;
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'sidequest-wave-gate-'));
  const worktree = path.join(parent, 'wave');
  let added = false;
  const cleanup = () => {
    try {
      // A `worktree add` killed mid-checkout leaves its registration locked, which
      // prune skips; the second --force removes it (as buildPrWave does).
      integrationGit(repo, ['worktree', 'remove', '--force', ...(added ? [] : ['--force']), worktree]);
    } catch (_) { /* never registered, or already gone */ }
    try { fs.rmSync(parent, { recursive: true, force: true }); } catch (_) { /* best effort */ }
    try { integrationGit(repo, ['worktree', 'prune']); } catch (_) { /* best effort */ }
  };
  const refuse = (result: any) => { cleanup(); return result; };
  try {
    addIntegrationWorktree(repo, ['--detach', worktree, baselineCommit]);
    added = true;
  } catch (error: any) {
    return refuse({
      ok: false,
      reason: 'assembled_wave_tree_unavailable',
      message: `Wave ${waveId} could not build its gate tree at baseline ${baselineCommit}: ${integrationGitError(error)} No verifier ran and no candidate was rejected; retry once the baseline resolves in ${repo}.`,
    });
  }
  const participants: Array<{ ref: string; commit: string; landed?: true }> = [];
  for (const ticket of tickets) {
    const commit = String(ticket.submission?.commit || '').trim().toLowerCase();
    if (ticket.submission?.noOp || !commit) continue;
    // A candidate whose every patch already sits on the tree (cherry-picked or
    // rebased onto the target, then possibly edited there) is part of the
    // baseline already; merging its original commits again would only conflict
    // with the target's own later edits.
    if (candidatePatchesLanded(worktree, commit)) {
      participants.push({ ref: ticket.ref, commit, landed: true });
      continue;
    }
    try {
      integrationGit(worktree, ['merge', '--no-ff', '--no-edit', commit]);
    } catch (error: any) {
      const conflictedPaths = unmergedIntegrationPaths(worktree);
      return refuse({
        ok: false,
        reason: conflictedPaths.length ? 'assembled_wave_conflict' : 'assembled_wave_tree_unavailable',
        participant: ticket.ref,
        conflictedPaths,
        message: `Wave ${waveId} could not assemble its gate tree: merging ${ticket.ref} (${commit}) onto baseline ${baselineCommit}${participants.length ? ` after ${participants.map((entry) => entry.ref).join(', ')}` : ''} failed. ${integrationConflictMessage(error, conflictedPaths)} No verifier ran and every candidate stays parked; rebase ${ticket.ref} onto the other participants' changes and resubmit it, or assemble it in a separate wave.`,
      });
    }
    participants.push({ ref: ticket.ref, commit });
  }
  let setupFailure: any;
  try {
    setupFailure = provisionWorktreeSync(repo, worktree, boardConfig(slug) || {}, { setupTimeoutMs });
  } catch (error: any) {
    return refuse({ ok: false, reason: 'assembled_wave_environment_problem', message: `Wave ${waveId} could not provision its gate tree: ${error?.message || error}. No verifier ran and no candidate was rejected.` });
  }
  if (setupFailure) {
    const { command, reason, stderrTail } = setupFailure;
    return refuse({ ok: false, reason: 'assembled_wave_environment_problem', message: `Wave ${waveId} gate tree setup ${JSON.stringify(command)} ${reason}.${stderrTail ? ` ${stderrTail}` : ''} No verifier ran and no candidate was rejected; fix the configured worktreeSetup and retry.` });
  }
  const treeHead = integrationGit(worktree, ['rev-parse', 'HEAD']).toLowerCase();
  return {
    ok: true,
    cwd: worktree,
    tree: Object.freeze({ baseline: baselineCommit, head: treeHead, participants: Object.freeze(participants.map((entry) => Object.freeze(entry))) }),
    cleanup,
  };
}

// Names the tree a failed gate actually ran on, so a reader can reproduce it.
function assembledTreeNote(tree: any) {
  if (!tree?.head) return '';
  const refs = Array.isArray(tree.participants) ? tree.participants.map((entry: any) => entry.ref).join(', ') : '';
  return ` The gate ran on assembled tree ${tree.head}: baseline ${tree.baseline}${refs ? ` plus ${refs}` : ''}.`;
}

function authoritativeWaveVerification(slug: any, tickets: any[], waveId: string, supplied: any, opts?: any, baseline?: any) {
  const requirement = waveVerificationRequirement(tickets);
  if (!requirement.ok) return requirement;
  if (opts?.skipVerify === true) return { ok: true, verification: skippedVerification(requirement.requirement, opts.verificationWaiver) };
  if (requirement.requirement.command) {
    const timeoutMilliseconds = normalizeIntegrationVerifyTimeoutMs(boardConfig(slug)?.integrationVerifyTimeoutMs);
    const gateTree = assembledWaveGateTree(slug, tickets, baseline, waveId, timeoutMilliseconds);
    if (!gateTree.ok) return gateTree;
    try {
      // A wave with no Git tree to assemble keeps the project-defined working directory.
      const cwd = gateTree.cwd || readMeta(slug)?.path;
      const runComponent = (componentRequirement: any, logRef: string) => phasedIntegrationVerification('candidate', opts, componentRequirement, {
        cwd,
        timeoutMilliseconds,
        logPath: integrationVerifyLogPath(slug, { ref: logRef }),
        outputTailBytes: INTEGRATION_VERIFY_OUTPUT_TAIL_BYTES,
      });
      const verification = requirement.components.length > 1
        ? sequencedWaveVerification(requirement.components, (component, index) => runComponent(component.requirement, `${waveId}-verifier-${index + 1}`))
        : runComponent(requirement.requirement, waveId);
      return {
        ok: true,
        verification: gateTree.tree ? Object.freeze(Object.assign({}, verification, { assembledTree: gateTree.tree })) : verification,
      };
    } finally {
      gateTree.cleanup();
    }
  }
  if (!supplied || typeof supplied !== 'object' || String(supplied.kind || '') !== requirement.requirement.kind) {
    return {
      ok: false,
      reason: 'wave_verification_required',
      message: `Wave ${waveId} requires recorded ${requirement.requirement.kind} gate evidence from the project-defined verifier before delivery.`,
    };
  }
  return { ok: true, verification: supplied };
}

function assembledWaveForDelivery(slug: any, ticket: any) {
  const wave = ticket?.submission?.wave;
  if (!wave?.gate || wave.gate.state !== 'gate_passed') {
    return {
      ok: false,
      reason: 'assembled_wave_gate_required',
      message: `${ticket?.ref || 'Submission'} requires a passing assembled-wave gate before delivery. Assemble its submitted candidate and run the project-defined gate first.`,
    };
  }
  const participants = Array.isArray(wave.participants) ? wave.participants : [];
  if (participants.length !== 1 || participants[0] !== ticket.ref) {
    return {
      ok: false,
      reason: 'assembled_wave_delivery_required',
      message: `${ticket.ref} belongs to wave ${wave.id}; delivery must consume that exact assembled participant set rather than integrate one candidate separately.`,
    };
  }
  return { ok: true, wave };
}

function ensureSingletonAssembledWave(slug: any, idOrRef: any, opts?: any) {
  const ticket = getTicket(slug, idOrRef);
  if (!ticket) return { ok: false, reason: 'not_found' };
  if (opts?.skipVerify === true) {
    const waiver = validateVerificationWaiver(opts.verificationWaiver);
    if ('code' in waiver) return { ok: false, reason: waiver.code, message: waiver.message, ticket };
  }
  const existing = ticket.submission?.wave;
  const retryWithWaiver = existing?.gate?.state === 'gate_failed' && opts?.skipVerify === true;
  if (retryWithWaiver) {
    const assembled = assembleSubmissionWave(slug, [ticket.ref], {
      waveId: `delivery-${ticket.ref}-${crypto.randomBytes(6).toString('hex')}`,
      verification: ticket.submission?.verificationResult,
      skipVerify: true,
      verificationWaiver: opts.verificationWaiver,
      target: opts.target,
      onVerifyPhase: opts?.onVerifyPhase,
    });
    if (!assembled.ok) return assembled;
    return assembledWaveForDelivery(slug, getTicket(slug, ticket.id));
  }
  const admitted = assembledWaveForDelivery(slug, ticket);
  if (admitted.ok) return admitted;
  if (existing && existing.state !== 'invalidated') return admitted;
  const assembled = assembleSubmissionWave(slug, [ticket.ref], {
    waveId: `delivery-${ticket.ref}-${crypto.randomBytes(6).toString('hex')}`,
    verification: ticket.submission?.verificationResult,
    skipVerify: opts?.skipVerify === true,
    verificationWaiver: opts?.verificationWaiver,
    target: opts?.target,
    onVerifyPhase: opts?.onVerifyPhase,
  });
  if (!assembled.ok) return assembled;
  return assembledWaveForDelivery(slug, getTicket(slug, ticket.id));
}

function recordTicketWaveDelivery(slug: any, ticket: any, revision: any, verification: any) {
  const delivery = recordSubmissionWaveDelivery(slug, [ticket.ref], revision, verification);
  if (!delivery.ok) return delivery;
  return { ok: true, delivery: delivery.delivery };
}

function submissionWaveCandidate(ticket: any) {
  const submission = ticket?.submission;
  if (!submission) return null;
  const revision = submission.sourceRevision || (submission.commit
    ? { source: 'git', value: String(submission.commit).trim().toLowerCase(), observedAt: String(submission.at || new Date().toISOString()) }
    : null);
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
    verification: submission.verificationResult,
  };
}

function currentIntegrationWaveBaseline(slug: any, fallback: any, targetOverride?: any) {
  if (fallback?.revision?.source !== 'git') return fallback;
  const projectPath = String(readMeta(slug)?.path || '').trim();
  const target = targetOverride || integrationTarget(slug);
  const commit = waveTargetCommit(slug, projectPath, target);
  return Object.freeze({
    revision: Object.freeze({ source: 'git', value: commit, observedAt: new Date().toISOString() }),
    purpose: 'wave' as const,
  });
}

// Local delivery merges into the checked-out local branch, never into the
// remote-tracking ref. In remote mode an isolated dispatch bases on local main
// when it is ahead of origin, so pinning the wave to origin/main refused that
// candidate as baseline_moved even though its merge was a clean fast-forward
// (SQ-59). Pin to the local branch only when it already contains the upstream
// commit: every candidate admitted against the upstream stays admitted, and a
// local branch behind or beside origin keeps the upstream pin. PR delivery
// targets the remote branch, so it keeps the upstream pin as well.
function waveTargetCommit(slug: any, projectPath: string, target: any) {
  const upstreamCommit = integrationTargetCommit(projectPath, target);
  if (target?.mode !== 'remote' || !target?.branch || deliveryChannelFor(slug).mode === 'pr') return upstreamCommit;
  const git = (args: string[]) => execFileSync('git', args, { cwd: projectPath, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }).trim();
  try {
    const localCommit = git(['rev-parse', '--verify', `refs/heads/${target.branch}^{commit}`]);
    if (localCommit === upstreamCommit) return upstreamCommit;
    git(['merge-base', '--is-ancestor', upstreamCommit, localCommit]);
    return localCommit;
  } catch (_: any) {
    return upstreamCommit;
  }
}

function gitQuiet(projectPath: string, args: string[]) {
  if (!projectPath) return null;
  try {
    return execFileSync('git', args, { cwd: projectPath, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }).trim();
  } catch (_: any) {
    return null;
  }
}

function gitCommitExists(projectPath: string, value: string) {
  return Boolean(value) && gitQuiet(projectPath, ['rev-parse', '--verify', '--quiet', `${value}^{commit}`]) !== null;
}

function gitContains(projectPath: string, ancestor: string, descendant: string) {
  return gitQuiet(projectPath, ['merge-base', '--is-ancestor', ancestor, descendant]) !== null;
}

// SQ-385: a recorded dispatch baseline can name a commit the integration target
// does not contain. A release cut commits on local main, fails its gate, and
// resets main back, so every ticket dispatched in that window stays pinned to
// the rolled-back commit; a rework reuses the first attempt's baseline, so the
// record outlives the history it named either way. Judging that record alone
// refused candidates whose commits already sat on the restored target and cost
// four code-unchanged redispatches (SQ-383, SQ-350, SQ-192, SQ-388). When the
// recorded baseline resolves to a real commit the target does not contain,
// judge the candidate's REAL base: the candidate must no longer carry the
// unreachable commit (its content was rebased off that history) and must share
// history with the target, which is exactly the property the ancestor rule
// accepts for a baseline the target does contain. A baseline that resolves to
// no commit at all stays refused, because there is nothing to judge against.
function candidateRealBaseOnTarget(projectPath: string, baselineValue: string, candidateCommit: string, targetValue: string) {
  if (!gitCommitExists(projectPath, baselineValue) || !gitCommitExists(projectPath, candidateCommit)) return null;
  if (gitContains(projectPath, baselineValue, candidateCommit)) return null;
  const realBase = gitQuiet(projectPath, ['merge-base', candidateCommit, targetValue]);
  if (!realBase || !gitContains(projectPath, realBase, targetValue)) return null;
  return realBase;
}

function candidateBaselineAdmission(slug: any, candidate: any, waveBaseline: any): { compatible: boolean; rebaseline?: any } {
  const candidateRevision = candidate?.baseline?.revision;
  const waveRevision = waveBaseline?.revision;
  if (!candidateRevision || !waveRevision || candidateRevision.source !== waveRevision.source) return { compatible: false };
  if (candidateRevision.value === waveRevision.value) return { compatible: true };
  if (candidateRevision.source !== 'git') return { compatible: false };
  const projectPath = String(readMeta(slug)?.path || '').trim();
  if (gitContains(projectPath, candidateRevision.value, waveRevision.value)) return { compatible: true };
  const candidateCommit = candidate?.revision?.source === 'git' ? String(candidate.revision.value || '').trim() : '';
  const realBase = candidateRealBaseOnTarget(projectPath, candidateRevision.value, candidateCommit, waveRevision.value);
  if (!realBase) return { compatible: false };
  const at = new Date().toISOString();
  // The repair is persisted onto the submission when the wave assembles, so the
  // orchestrator rebaselines a provably-on-target candidate without any
  // redispatch, and a later re-assembly reads the corrected base.
  return {
    compatible: true,
    rebaseline: Object.freeze({
      revision: Object.freeze({ source: 'git', value: realBase, observedAt: at }),
      purpose: 'dispatch' as const,
      rebaselinedFrom: Object.freeze({ revision: Object.freeze({ ...candidateRevision }), reason: 'baseline_unreachable_from_target', at }),
    }),
  };
}

function waveCandidatesForBaseline(slug: any, candidates: any[], waveBaseline: any) {
  return candidates.map((candidate) => {
    const admission = candidateBaselineAdmission(slug, candidate, waveBaseline);
    return Object.freeze({
      ...candidate,
      baselineCompatible: admission.compatible,
      ...(admission.rebaseline ? { baselineRebaseline: admission.rebaseline } : {}),
    });
  });
}

function assembleSubmissionWave(slug?: any, refs?: any, opts?: any) {
  const participantRefs = Array.from(new Set((Array.isArray(refs) ? refs : [refs]).map((ref) => String(ref || '').trim()).filter(Boolean)));
  if (!participantRefs.length) return { ok: false, reason: 'wave_participants_required', message: 'Wave assembly requires one or more submitted participant refs.' };
  const tickets = participantRefs.map((ref) => getTicket(slug, ref));
  if (tickets.some((ticket) => !ticket)) return { ok: false, reason: 'not_found' };
  if (tickets.some((ticket) => !pendingSubmission(ticket))) {
    return { ok: false, reason: 'submitted_candidates_required', message: 'Wave assembly requires every participant to have a submitted candidate.' };
  }
  const waveId = String(opts?.waveId || `wave-${crypto.randomBytes(8).toString('hex')}`);
  const dependencies = opts?.dependencies && typeof opts.dependencies === 'object' ? opts.dependencies : {};
  const candidates = tickets.map(submissionWaveCandidate);
  if (candidates.some((candidate) => !candidate)) {
    return { ok: false, reason: 'wave_baseline_required', message: 'Every submitted candidate must retain its dispatch baseline, changed surfaces, and verifier evidence before wave assembly.' };
  }
  const waveCandidates = candidates.filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null);
  const scopeConflicts = waveScopeConflicts(slug, tickets);
  if (scopeConflicts.length) {
    return {
      ok: false,
      reason: 'candidate_overlap',
      conflicts: scopeConflicts,
      message: `Wave assembly paused because submitted candidates overlap: ${scopeConflicts.map((conflict) => `${conflict.participant} and ${conflict.sibling} (${conflict.surfaces.join(', ')})`).join('; ')}. These refs each hold a pending candidate that remains eligible for delivery, not merely a live declared scope; review-rejected candidates stay parked without blocking the wave. Assemble the named candidates in one wave so the delivery merge can check their actual content: integrate({ref:"<every named ref, comma-separated>", wave:{}}). Differing pinned verify commands do not block that wave, because its gate runs each participant's pinned command in sequence, so do not rework or re-pin them first. Otherwise resolve one candidate (deliver or supersede it) before assembling a singleton.`,
    };
  }
  const firstCandidate = waveCandidates[0];
  if (!firstCandidate) return { ok: false, reason: 'wave_baseline_required', message: 'Wave assembly requires a candidate baseline.' };
  const omittedPendingOverlaps = omittedPendingSubmissionOverlaps(slug, tickets);
  const opened = openWave({
    baseline: currentIntegrationWaveBaseline(slug, firstCandidate.baseline, opts?.target),
    participants: tickets.map((ticket) => ({
      ref: ticket.ref,
      dependencies: Array.isArray(dependencies[ticket.ref]) ? dependencies[ticket.ref] : [],
      declaredSurfaces: executionScope(slug, ticket),
    })),
  });
  if ('code' in opened) return { ok: false, reason: opened.code, message: opened.message };
  const admittedCandidates = waveCandidatesForBaseline(slug, waveCandidates, opened.baseline);
  const decision = assembleWave(opened, admittedCandidates);
  if (!decision.ok) {
    // The MCP ack keeps only reason and message, so the per-candidate cause must
    // travel in the message or the caller cannot tell a moved baseline from an
    // out-of-scope surface without a manual git cross-check (SQ-59).
    const causes = decision.invalidated.map((entry: { ref: string; reason: string; message: string }) => `${entry.ref} ${entry.reason}: ${entry.message}`).join(' ');
    return {
      ok: false,
      reason: 'wave_invalidated',
      message: `Wave ${waveId} could not assemble at the current integration target ${opened.baseline.revision.source}:${opened.baseline.revision.value}. ${causes} Submitted candidates remain parked with their existing verification evidence.`,
      invalidated: decision.invalidated,
      wave: { id: waveId, baseline: opened.baseline },
    };
  }
  const verification = authoritativeWaveVerification(slug, tickets, waveId, opts?.verification, opts, opened.baseline);
  if (!verification.ok || !('verification' in verification)) return verification;
  const gate = recordAssembledWaveGate(decision.assembly, verification.verification);
  transaction(() => {
    for (const ticket of tickets) {
      const current = getTicket(slug, ticket.id);
      if (!current?.submission) continue;
      // SQ-385: a candidate admitted on its real base keeps a baseline record the
      // target cannot reach, which would refuse it again on the next assembly.
      // Rebaseline the submission in place, with provenance, instead.
      const rebaseline = admittedCandidates.find((entry: any) => entry.ref === current.ref)?.baselineRebaseline;
      if (rebaseline) current.submission.baseline = rebaseline;
      current.submission.wave = {
        id: waveId,
        baseline: opened.baseline,
        participants: participantRefs,
        dependencies,
        declaredSurfaces: opened.declaredSurfaces,
        state: gate?.state || 'assembled',
        ...(gate ? { gate: { verification: gate.verification, state: gate.state } } : {}),
      };
      const assembledAttempt = transitionAttempt(current.lifecycleAttempt, 'assemble');
      if (!attemptDiagnostic(assembledAttempt)) recordLifecycleAttempt(current, assembledAttempt);
      current.updatedAt = new Date().toISOString();
      putTicket(slug, current);
      queueEventNotification(slug, current, 'status', 'wave');
    }
  });
  if (gate.state === 'gate_failed') {
    const wave = { id: waveId, baseline: opened.baseline, participants: participantRefs };
    if (gate.verification.status === 'toolchain_missing') {
      const worktreeSetup = String(boardConfig(slug)?.worktreeSetup || '').trim();
      const setupEvidence = worktreeSetup
        ? `Configured worktree setup ${JSON.stringify(worktreeSetup)} should provide that command before the gate runs.`
        : 'No worktree setup is configured to provide the missing command or dependencies; board_config worktreeSetup or worktreeDependencyPaths can provision them for every worktree.';
      return {
        ok: false,
        reason: 'assembled_wave_environment_problem',
        message: `Wave ${waveId} gate could not run because its verification environment is incomplete. ${gate.verification.evidence} ${setupEvidence} Provision the gate environment and retry; no candidate was rejected.`,
        wave,
        assembly: decision.assembly,
        gate,
      };
    }
    return {
      ok: false,
      reason: 'assembled_wave_gate_failed',
      message: gate.verification?.status === 'timeout'
        ? withVerificationTimeoutGuidance(slug, `Wave ${waveId} gate returned timeout.`, gate.verification)
        : `Wave ${waveId} gate returned ${gate.verification.status}.${Array.isArray((gate.verification as any).components) ? ` ${gate.verification.evidence}` : ''}${assembledTreeNote((gate.verification as any).assembledTree)} Refresh and reverify its candidates before delivery.`,
      wave,
      assembly: decision.assembly,
      gate,
    };
  }
  return {
    ok: true,
    wave: { id: waveId, baseline: opened.baseline, participants: participantRefs },
    assembly: decision.assembly,
    gate,
    ...(omittedPendingOverlaps.length ? { omittedPendingOverlaps } : {}),
  };
}

function recordSubmissionWaveDelivery(slug?: any, refs?: any, revision?: any, verification?: any) {
  const participantRefs = Array.from(new Set((Array.isArray(refs) ? refs : [refs]).map((ref) => String(ref || '').trim()).filter(Boolean)));
  if (!participantRefs.length) return { ok: false, reason: 'wave_participants_required', message: 'Delivery requires the exact assembled participant refs.' };
  const tickets = participantRefs.map((ref) => getTicket(slug, ref));
  if (tickets.some((ticket) => !ticket?.submission?.wave)) {
    return { ok: false, reason: 'assembled_wave_gate_required', message: 'Delivery requires every exact participant to retain a passing assembled-wave gate.' };
  }
  const waveState = tickets[0].submission.wave;
  const expectedParticipants = Array.isArray(waveState.participants) ? waveState.participants.slice().sort() : [];
  if (expectedParticipants.length !== participantRefs.length
    || expectedParticipants.some((ref: string, index: number) => ref !== participantRefs.slice().sort()[index])
    || tickets.some((ticket) => ticket.submission.wave.id !== waveState.id || ticket.submission.wave.gate?.state !== 'gate_passed')) {
    return { ok: false, reason: 'assembled_wave_gate_required', message: 'Delivery requires the exact participant set from one passing assembled wave.' };
  }
  const opened = openWave({
    baseline: waveState.baseline,
    participants: tickets.map((ticket) => ({
      ref: ticket.ref,
      dependencies: Array.isArray(waveState.dependencies?.[ticket.ref]) ? waveState.dependencies[ticket.ref] : [],
      declaredSurfaces: executionScope(slug, ticket),
    })),
  });
  if ('code' in opened) return { ok: false, reason: opened.code, message: opened.message };
  const candidates = tickets.map(submissionWaveCandidate);
  if (candidates.some((candidate) => !candidate)) return { ok: false, reason: 'wave_candidate_required', message: 'Delivery requires the immutable candidates that passed assembly.' };
  const assembly = { wave: opened, candidates, state: 'assembled' as const };
  const delivery = recordWaveDelivery({ assembly, verification: waveState.gate.verification, state: 'gate_passed' }, revision, verification);
  if ('code' in delivery) return { ok: false, reason: delivery.code, message: delivery.message };
  transaction(() => {
    for (const ticket of tickets) {
      const current = getTicket(slug, ticket.id);
      if (!current?.submission?.wave) continue;
      current.submission.wave.delivery = delivery;
      current.submission.wave.state = delivery.state;
      current.updatedAt = new Date().toISOString();
      putTicket(slug, current);
      queueEventNotification(slug, current, 'status', 'wave');
    }
  });
  return { ok: delivery.state === 'delivered', delivery };
}

// PR delivery (US-3): a wave whose PR is open holds
// integration = { outcome: 'awaiting-merge', pr } on every participant. It is
// stored inside the submission JSON, so it survives a session restart with no
// schema change. The participants stay pending submissions (no integratedAt)
// and their lifecycle attempt stays 'assembled' until the merge is reconciled.
const AWAITING_MERGE_PRIOR_OUTCOMES = new Set([undefined, null, '', 'pending', 'failed', AWAITING_MERGE_OUTCOME]);

function waveRecordRefs(ticket: any) {
  const refs = ticket?.submission?.wave?.participants;
  return Array.isArray(refs) ? refs.map((ref: any) => String(ref || '').trim()).filter(Boolean).sort() : [];
}

// Plain code-unit order, the same order Array.prototype.sort gives the refs.
function byTicketRef(a: any, b: any) {
  const left = String(a?.ref);
  const right = String(b?.ref);
  return left < right ? -1 : left > right ? 1 : 0;
}

function sameRefs(left: string[], right: string[]) {
  return left.length === right.length && left.every((ref, index) => ref === right[index]);
}

// Checks every participant of one wave before any write. Returns the refusal,
// or the participants (sorted by ref) that the mark may write.
function awaitingMergeParticipants(slug: any, waveId: string, pr: any) {
  const members = listTickets(slug).filter((ticket: any) => ticket?.submission?.wave?.id === waveId);
  if (!members.length) {
    return { ok: false, reason: 'wave_not_found', message: `No submission belongs to wave ${waveId}. Assemble the wave before recording its PR.` };
  }
  const participants = waveRecordRefs(members[0]);
  const memberRefs = members.map((ticket: any) => String(ticket.ref)).sort();
  if (!participants.length || !sameRefs(participants, memberRefs) || members.some((ticket: any) => !sameRefs(waveRecordRefs(ticket), participants))) {
    return {
      ok: false,
      reason: 'wave_participants_changed',
      message: `Wave ${waveId} no longer holds its assembled participant set (recorded ${participants.join(', ') || 'none'}; still in the wave ${memberRefs.join(', ')}). Reassemble the wave before recording a PR.`,
      participants,
      members: memberRefs,
    };
  }
  const tickets = members.slice().sort(byTicketRef);
  const notPending = tickets.filter((ticket: any) => !pendingSubmission(ticket)).map((ticket: any) => ticket.ref);
  if (notPending.length) {
    return { ok: false, reason: 'wave_participant_not_pending', message: `Wave ${waveId} participant(s) ${notPending.join(', ')} no longer hold a pending submission; a PR cannot be recorded for them.`, refs: notPending };
  }
  for (const ticket of tickets) {
    const integration = ticket.submission.integration || {};
    if (!AWAITING_MERGE_PRIOR_OUTCOMES.has(integration.outcome) || integration.deliveredAt || integration.resultingHead) {
      return { ok: false, reason: 'wave_integration_settled', message: `${ticket.ref} already records integration outcome ${JSON.stringify(integration.outcome || 'delivered')}; wave ${waveId} cannot move to awaiting-merge.`, ref: ticket.ref };
    }
    // Only this wave's own open PR can conflict; an earlier wave's record is replaced.
    if (integration.outcome === AWAITING_MERGE_OUTCOME && isWavesPr(integration.pr, waveId) && integration.pr.number !== pr.number) {
      return { ok: false, reason: 'wave_pr_mismatch', message: `Wave ${waveId} is already awaiting PR #${integration.pr.number}; refusing to record PR #${pr.number} over it.`, pr: integration.pr };
    }
  }
  return { ok: true, tickets };
}

// Records the wave's open PR on every participant in one transaction: all of
// them move to awaiting-merge, or none does. Re-recording the same PR number
// is idempotent and refreshes the stored PR fields.
function markWaveAwaitingMerge(slug?: any, waveId?: any, pr?: any) {
  const id = typeof waveId === 'string' ? waveId.trim() : '';
  const record = validateWavePullRequest(id, pr);
  if ('code' in record) return { ok: false, reason: record.code, message: record.message };
  const now = new Date().toISOString();
  return transaction(() => {
    const checked = awaitingMergeParticipants(slug, id, record);
    if (!checked.ok) return checked;
    const tickets = (checked as any).tickets;
    for (const ticket of tickets) {
      const previous = ticket.submission.integration || {};
      // An earlier wave's PR record is that wave's history: its failure fields
      // and awaiting-merge time do not carry onto this wave's PR (SQ-437).
      const earlierWave = !!previous.pr && !isWavesPr(previous.pr, id);
      const kept = earlierWave ? withoutReconcileFailure(previous) : previous;
      const awaitingMergeAt = !earlierWave && previous.outcome === AWAITING_MERGE_OUTCOME && previous.awaitingMergeAt ? previous.awaitingMergeAt : now;
      ticket.submission.integration = Object.assign({}, kept, { outcome: AWAITING_MERGE_OUTCOME, pr: { ...record }, awaitingMergeAt });
      // The PR is durable now; the interrupted-open record has done its job (SQ-374).
      if (ticket.submission.wave) delete ticket.submission.wave.prOpening;
      ticket.updatedAt = now;
      putTicket(slug, ticket);
      queueEventNotification(slug, ticket, 'status', 'integration');
    }
    return { ok: true, waveId: id, participants: tickets.map((ticket: any) => ticket.ref), pr: { ...record } };
  });
}

// Every wave whose PR is open, oldest PR first. participants are the refs that
// currently hold the awaiting-merge record for that wave.
function findAwaitingMergeWaves(slug?: any) {
  const waves = new Map<string, { waveId: string; participants: string[]; pr: any }>();
  const tickets = listTickets(slug)
    .filter((ticket: any) => pendingSubmission(ticket)
      && ticket.submission.integration?.outcome === AWAITING_MERGE_OUTCOME
      && isWavesPr(ticket.submission.integration.pr, ticket.submission.wave?.id))
    .sort(byTicketRef);
  for (const ticket of tickets) {
    const waveId = String(ticket.submission.wave.id);
    const wave = waves.get(waveId) || { waveId, participants: [], pr: ticket.submission.integration.pr || null };
    wave.participants.push(ticket.ref);
    waves.set(waveId, wave);
  }
  return Array.from(waves.values()).sort((a, b) => String(a.pr?.openedAt || '').localeCompare(String(b.pr?.openedAt || '')) || a.waveId.localeCompare(b.waveId));
}

// The PR recorded for one wave, or null. A pending participant's record wins
// over one kept on an already-closed participant. A participant reassembled
// into this wave may still carry an earlier wave's PR; that one is not this
// wave's and is never returned for it (SQ-437).
function readWavePr(slug?: any, waveId?: any) {
  const id = typeof waveId === 'string' ? waveId.trim() : '';
  if (!id) return null;
  const holders = listTickets(slug)
    .filter((ticket: any) => ticket?.submission?.wave?.id === id && isWavesPr(ticket.submission.integration?.pr, id))
    .sort((a: any, b: any) => Number(pendingSubmission(b)) - Number(pendingSubmission(a)) || byTicketRef(a, b));
  return holders.length ? { ...holders[0].submission.integration.pr } : null;
}

// The integration queue: every ticket parked ready-for-integration, oldest
// submission first — the order the publish transaction integrates them in.
function submissionsPayload(slug?: any) {
  const tickets = listTickets(slug)
    .filter((t?: any) => !t.archived && t.status !== 'done' && pendingSubmission(t))
    .sort((a?: any, b?: any) => String(a.submission.at).localeCompare(String(b.submission.at)))
    .map((t?: any) => ({
      ref: t.ref,
      title: t.title,
      status: t.status,
      files: Array.isArray(t.files) ? t.files : [],
      executorVerify: t.executorVerify || null,
      submission: submissionProjection(t.submission),
    }));
  return { tickets, count: tickets.length, delivery: boardConfig(slug)?.delivery || 'merge' };
}


  return { DEFAULT_CHECKPOINT_TTL_MIN, MAX_CHECKPOINT_TTL_MIN, REJECTION_REVIEW_MAX, REJECTION_REASON_MAX, checkpointTtlMs, checkpointProjection, oracleProjection, checkpointTicket, submissionReadiness, submissionProjection, pendingSubmission, submissionUsesGit, workingTreeVerification, verifyIntegration, validateIntegrationSubmission, recordDeliveredSubmission, recordAbandonedSubmission, integrateSubmission, integrateSubmissionWave, closeSubmissionAsSuperseded, submissionOwnershipFailure, submitTicket, recordVerificationCapture, recordSubmissionRejection, reconcileSubmissionRejections, reworkSubmission, clearSubmission, assembleSubmissionWave, recordSubmissionWaveDelivery, markWaveAwaitingMerge, findAwaitingMergeWaves, readWavePr, setGitHubPrPort, submissionsPayload };
}

// githubText and wavePullRequestText are exported for the PR-text sanitizer
// tests: they are pure text builders, and the text they return is exactly what
// `gh pr create` is handed. integrationGitError is exported for the same reason:
// it is the pure formatter behind every integration git refusal message.
module.exports = { createSubmissions, githubText, wavePullRequestText, integrationGitError, waivedSubmissionCandidate, verifiedSubmissionCandidate };
