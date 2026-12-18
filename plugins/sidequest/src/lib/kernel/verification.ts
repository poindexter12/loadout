'use strict';

import path from 'node:path';
import type { Diagnostic } from './index.js';

export const VERIFICATION_KINDS = ['suite', 'command', 'document', 'link', 'schema', 'manual', 'attestation', 'review', 'custom'] as const;
export type VerificationKind = (typeof VERIFICATION_KINDS)[number];

export const VERIFICATION_STATUSES = ['passed', 'failed_suite', 'toolchain_missing', 'could_not_run', 'timeout', 'manual', 'attestation', 'skipped', 'failed_check'] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

export type VerificationSuite = Readonly<{
  name: string;
  cwd: string;
  setup?: string | null;
  command: string;
}>;

export type VerificationRequirement = Readonly<{
  kind: VerificationKind;
  evidenceContract: string;
  command?: string;
  suite?: VerificationSuite;
  artifact?: string;
}>;

export type VerificationWaiver = Readonly<{
  authority: string;
  reason: string;
  affectedGate: string;
  scope?: string;
  expiresAt?: string;
}>;

export type VerificationResult = Readonly<{
  kind: VerificationKind | string;
  status: VerificationStatus;
  evidence: string;
  command?: string | null;
  logPath?: string | null;
  exitCode?: number | null;
  shell?: string | null;
  timeoutMilliseconds?: number;
  outputTail?: string | null;
  failureIdentities?: readonly string[];
  waiver?: VerificationWaiver;
  diagnostics?: readonly Diagnostic[];
}>;

export type CompletedVerificationCapture = Readonly<{
  id: string;
  ticket: string;
  command: string;
  status: VerificationStatus;
  candidate: Readonly<{ source: string; value: string }>;
  completedAt: string;
  worktree?: string;
  logPath?: string | null;
  exitCode?: number | null;
  shell?: string | null;
  waitedForSlotMs?: number;
  queuePosition?: number;
  dispatchNonce: string;
}>;

type VerificationCandidate = Readonly<{ source: string; value: string }>;

type RequirementInput = Readonly<{
  kind?: string;
  evidence?: string;
  command?: string;
  artifact?: string;
  suite?: Readonly<{ name?: string; cwd?: string; setup?: string | null; command?: string }> | null;
}>;

type Capture = Readonly<{
  status: string;
  reason?: string;
  command?: string;
  logPath?: string;
  exitCode?: number | null;
}>;

function nonEmpty(value: unknown): string {
  return String(value || '').trim();
}

function requiredKind(value: string): VerificationKind {
  return (VERIFICATION_KINDS as readonly string[]).includes(value) ? value as VerificationKind : 'custom';
}

export function classifyVerificationKind(verify: unknown, declaredKind?: unknown): VerificationKind {
  if (/^manual:\s+/i.test(nonEmpty(verify))) return 'manual';
  return requiredKind(nonEmpty(declaredKind || 'command').toLowerCase());
}

function suiteFrom(input: RequirementInput): VerificationSuite | undefined {
  if (!input.suite) return undefined;
  const name = nonEmpty(input.suite.name);
  const cwd = nonEmpty(input.suite.cwd);
  const command = nonEmpty(input.suite.command);
  return name && cwd && command
    ? Object.freeze({ name, cwd, setup: input.suite.setup || null, command })
    : undefined;
}

function suiteCommand(suite: VerificationSuite): string {
  return `cd ${suite.cwd} && ${[suite.setup, suite.command].filter(Boolean).join(' && ')}`;
}

export function validationDiagnostic(code: string, message: string): Diagnostic {
  return Object.freeze({ code, message, actionable: true });
}

export function verificationRequirement(input: RequirementInput): VerificationRequirement {
  const kind = classifyVerificationKind(input.evidence || input.command, input.kind);
  const evidence = nonEmpty(input.evidence);
  const command = nonEmpty(input.command || (kind === 'command' ? evidence : ''));
  const suite = suiteFrom(input);
  if (kind === 'attestation') {
    const artifact = nonEmpty(input.artifact);
    return Object.freeze({ kind, artifact, evidenceContract: `attestation evidence for ${artifact}` });
  }
  if (kind === 'review') return Object.freeze({ kind, evidenceContract: evidence || 'independent review findings' });
  if (kind === 'manual') return Object.freeze({ kind, evidenceContract: evidence.replace(/^manual:\s*/i, '') || 'manual verification evidence' });
  if (kind === 'suite' || (!command && suite)) {
    if (!suite) return Object.freeze({ kind: 'suite', ...(command ? { command } : {}), evidenceContract: evidence || 'named suite output' });
    return Object.freeze({ kind: 'suite', suite, command: suiteCommand(suite), evidenceContract: `suite ${suite.name} output` });
  }
  if (['document', 'link', 'schema', 'custom'].includes(kind)) {
    return Object.freeze({ kind, evidenceContract: evidence || `${kind} verification evidence` });
  }
  return Object.freeze({ kind: 'command', command: command || undefined, evidenceContract: command || 'command output' });
}

export function verificationWaiverDiagnostic(waiver: VerificationWaiver): Diagnostic {
  return validationDiagnostic('verification_waived', `Verification gate ${waiver.affectedGate} waived by ${waiver.authority}: ${waiver.reason}`);
}

export function validateVerificationWaiver(value: unknown, now = new Date()): VerificationWaiver | Diagnostic {
  if (!value || typeof value !== 'object') return validationDiagnostic('verification_waiver_required', 'Skipping required verification requires a human waiver with authority, reason, affectedGate, and bounded scope or expiry.');
  const waiver = value as Record<string, unknown>;
  const authority = nonEmpty(waiver.authority);
  const reason = nonEmpty(waiver.reason);
  const affectedGate = nonEmpty(waiver.affectedGate);
  const scope = nonEmpty(waiver.scope);
  const expiresAt = nonEmpty(waiver.expiresAt);
  if (!authority || !reason || !affectedGate || (!scope && !expiresAt)) {
    return validationDiagnostic('verification_waiver_incomplete', 'A verification waiver requires authority, reason, affectedGate, and either scope or expiresAt.');
  }
  if (expiresAt && (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= now.getTime())) {
    return validationDiagnostic('verification_waiver_expired', 'A verification waiver expiry must be a future ISO timestamp.');
  }
  return Object.freeze({ authority, reason, affectedGate, ...(scope ? { scope } : {}), ...(expiresAt ? { expiresAt: new Date(expiresAt).toISOString() } : {}) });
}

export function verificationAccepted(result: VerificationResult): boolean {
  if (result.status === 'passed' || result.status === 'manual' || result.status === 'attestation') return true;
  if (result.status !== 'skipped') return false;
  return !('code' in validateVerificationWaiver(result.waiver));
}

export function verificationOutcome(result: VerificationResult): string {
  return verificationAccepted(result) ? 'verified' : `verification_${String(result.status).replace(/[^a-z0-9]+/gi, '_').toLowerCase()}`;
}

export function verificationFailureDiagnostic(result: VerificationResult): Diagnostic | null {
  if (verificationAccepted(result)) return null;
  const identities = result.failureIdentities?.length ? ` Failures: ${result.failureIdentities.join(', ')}.` : '';
  return validationDiagnostic(`verification_${String(result.status).replace(/[^a-z0-9]+/gi, '_').toLowerCase()}`, `Required ${result.kind} verification returned ${result.status}.${identities}`);
}

// SQ-179: the one sanctioned way out of verification_capture_required when a capture of the
// exact candidate failed only from host load (a capture-budget timeout, or a port/process race
// while other suites ran) and reruns keep failing. Before this the only observed escape was an
// orchestrator hand-pointing refs/sidequest/<ref> with git update-ref, outside the board. A
// waiver is an orchestrator comment line on the ticket, so the thread is its audit record:
//   [sidequest:capture-waiver] capture=<id> signature=<status[:exit-N]> authority=<who>; <reason>
// It binds one recorded capture of this candidate, pinned command, and dispatch attempt; only a
// timeout or failed_suite capture qualifies; the signature must name that capture's failure
// exactly; the claim holder and the submitter cannot author it. Integration verification still
// runs the pinned command on the integrated tree, so the waiver lifts only the submit gate.
export const CAPTURE_WAIVER_MARKER = '[sidequest:capture-waiver]';
export const CAPTURE_WAIVER_GATE = 'verification_capture_required';
export const LOAD_ONLY_CAPTURE_STATUSES: readonly VerificationStatus[] = Object.freeze(['timeout', 'failed_suite'] as VerificationStatus[]);
const CAPTURE_WAIVER_REASON_MIN = 20;
const CAPTURE_WAIVER_LINE = /^\[sidequest:capture-waiver\]\s+capture=(\S+)\s+signature=(\S+)\s+authority=([^;]+);\s*(.*)$/i;

export type CaptureWaiverComment = Readonly<{ by?: unknown; body?: unknown; id?: unknown }>;
// SQ-81: `carriedCandidates` names earlier candidates whose capture the submitted candidate
// inherits. The caller (store/submissions.ts) proves each one is an ancestor whose diff to the
// submitted candidate touches only `.release/unreleased/`, so the kernel stays git-free and
// widens candidate equality to exactly those proven commits, never to a path pattern.
export type CaptureWaiverOptions = Readonly<{ comments?: readonly CaptureWaiverComment[]; excludedAuthors?: readonly string[]; carriedCandidates?: readonly string[] }>;
type CaptureWaiverMarker = Readonly<{ captureId: string; signature: string; authority: string; reason: string; by: string }>;

export function captureFailureSignature(capture: Readonly<{ status: string; exitCode?: number | null }>): string {
  return capture.exitCode == null ? String(capture.status) : `${capture.status}:exit-${capture.exitCode}`;
}

// SQ-306: the markers whose effect the board decides from the RECORDED AUTHOR of the comment
// carrying them, not from anything in the body. On SQ-299 an orchestrator posted a capture waiver
// with no `by`; the comment write defaulted the author to the live claim holder, the `authority=`
// field in the body changed nothing, and submit discarded the waiver as self-authored. A comment
// that decides something its default author is forbidden from deciding must never get a default
// author, so every write path refuses one of these without an explicit `by`.
export const AUTHORITY_COMMENT_MARKERS: readonly string[] = Object.freeze([CAPTURE_WAIVER_MARKER]);

export function authorityCommentMarkers(body?: unknown): readonly string[] {
  const lines = String(body || '').split(/\r?\n/).map((line) => line.trim().toLowerCase());
  return Object.freeze(AUTHORITY_COMMENT_MARKERS.filter(
    (marker) => lines.some((line) => line.startsWith(marker.toLowerCase())),
  ));
}

export function authorityCommentAuthorMessage(markers: readonly string[]): string {
  const named = (markers.length ? markers : AUTHORITY_COMMENT_MARKERS).join(' / ');
  return `A ${named} comment is judged by its recorded author, and a comment posted without "by" is attributed to whoever holds the claim — who is forbidden from waiving its own capture. Nothing was recorded. Repost it with by:"<your control-plane identity>", the same identity integrate, verdict and done require; the "authority=" field inside the body never overrides the recorded author.`;
}

export function captureWaiverMarkers(comments: readonly CaptureWaiverComment[] = []) {
  const markers: CaptureWaiverMarker[] = [];
  const malformed: string[] = [];
  for (const comment of comments) {
    const by = String(comment?.by || '').trim();
    for (const rawLine of String(comment?.body || '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.toLowerCase().startsWith(CAPTURE_WAIVER_MARKER)) continue;
      const match = line.match(CAPTURE_WAIVER_LINE);
      const reason = String(match?.[4] || '').trim();
      if (!match || reason.length < CAPTURE_WAIVER_REASON_MIN) {
        malformed.push(`malformed waiver by ${by || '<unknown>'} (needs capture=, signature=, authority=, and a reason of at least ${CAPTURE_WAIVER_REASON_MIN} characters after ";")`);
        continue;
      }
      markers.push(Object.freeze({ captureId: String(match[1]), signature: String(match[2]), authority: String(match[3]).trim(), reason, by }));
    }
  }
  return { markers, malformed };
}

// SQ-306: a waiver used to be recorded, sit visibly in the thread, and then be discarded at the
// executor's next submit with no write-time signal at all. By then an amendment had been made on
// the assumption it was in force, costing a second full-suite capture and a second waiver. This is
// the same judgement the submit gate makes, run at post time so the poster learns it immediately:
// is the author eligible, is the capture a waivable one recorded under that id for this attempt,
// and does the capture's candidate still match the live pinned candidate.
export type CaptureWaiverBindingInput = Readonly<{
  comment: CaptureWaiverComment;
  captures?: readonly CompletedVerificationCapture[];
  claimHolder?: unknown;
  dispatchNonce?: unknown;
  pinnedCandidate?: unknown;
}>;

export type CaptureWaiverBinding = Readonly<{
  capture: string | null;
  author: string | null;
  authorEligible: boolean;
  captureKnown: boolean;
  candidate: string | null;
  candidateMatchesPinned: boolean | null;
  binds: boolean;
  note: string;
}>;

export function captureWaiverBinding(input: CaptureWaiverBindingInput): CaptureWaiverBinding | null {
  const { markers, malformed } = captureWaiverMarkers([input.comment]);
  if (!markers.length) {
    if (!malformed.length) return null;
    return Object.freeze({
      capture: null,
      author: String(input.comment?.by || '').trim() || null,
      authorEligible: false,
      captureKnown: false,
      candidate: null,
      candidateMatchesPinned: null,
      binds: false,
      note: `This waiver cannot bind: ${malformed[malformed.length - 1]}. Nothing waives the capture gate until a well-formed line is posted.`,
    });
  }
  const marker = markers[markers.length - 1]!;
  const claimHolder = String(input.claimHolder || '').trim();
  const nonce = String(input.dispatchNonce || '').trim();
  const pinned = String(input.pinnedCandidate || '').trim().toLowerCase();
  const recorded = (input.captures || []).find((capture) => capture && capture.id === marker.captureId) || null;
  const candidate = String(recorded?.candidate?.value || '').trim().toLowerCase() || null;
  const authorEligible = Boolean(marker.by) && marker.by !== claimHolder;
  const waivableStatus = Boolean(recorded) && LOAD_ONLY_CAPTURE_STATUSES.includes(recorded!.status);
  const sameAttempt = Boolean(recorded) && (!nonce || String(recorded!.dispatchNonce || '') === nonce);
  const signatureMatches = Boolean(recorded) && marker.signature === captureFailureSignature(recorded!);
  const captureKnown = waivableStatus && sameAttempt && signatureMatches;
  const candidateMatchesPinned = !candidate || !pinned ? null : candidate === pinned;

  const problems: string[] = [];
  if (!authorEligible) {
    problems.push(marker.by
      ? `its recorded author ${marker.by} holds the claim, and the claim holder or submitter cannot waive its own capture`
      : 'it has no recorded author');
  }
  if (!recorded) problems.push(`capture ${marker.captureId} is not recorded on this ticket`);
  else if (!waivableStatus) problems.push(`capture ${marker.captureId} is ${recorded.status}, and only a ${LOAD_ONLY_CAPTURE_STATUSES.join(' or ')} capture can be waived`);
  else if (!sameAttempt) problems.push(`capture ${marker.captureId} belongs to an earlier dispatch attempt, not ${nonce}`);
  else if (!signatureMatches) problems.push(`signature ${marker.signature} does not match the recorded ${captureFailureSignature(recorded)}`);
  if (candidateMatchesPinned === false) problems.push(`capture ${marker.captureId} checked candidate ${candidate}, and the live pinned candidate is ${pinned}`);

  const binds = problems.length === 0;
  const note = binds
    ? `This waiver binds capture ${marker.captureId} (${captureFailureSignature(recorded!)}) of candidate ${candidate || '<unrecorded>'}. It stops binding the moment that candidate changes, so an amended or re-created commit needs a fresh passing capture or a fresh waiver.`
    : `This waiver cannot bind as posted: ${problems.join('; ')}. It is recorded as thread evidence, and submit will refuse the capture gate until each of those is fixed.`;

  return Object.freeze({
    capture: marker.captureId,
    author: marker.by || null,
    authorEligible,
    captureKnown,
    candidate,
    candidateMatchesPinned,
    binds,
    note,
  });
}

function captureWaiverGuidance(ticket: string, eligible: readonly CompletedVerificationCapture[], rejected: readonly string[]): string {
  const latest = eligible[eligible.length - 1];
  const capture = latest ? latest.id : '<id>';
  const signature = latest ? captureFailureSignature(latest) : '<status[:exit-N]>';
  return [
    ' If captures fail only from host load (a timeout at the capture budget, or a port or process race while other suites run) and reruns keep failing, do not hand-edit refs/sidequest or retarget the submission.',
    ` Keep the claim, comment the capture id, failure signature, and log evidence, and ask the orchestrator to post "${CAPTURE_WAIVER_MARKER} capture=${capture} signature=${signature} authority=<who>; <reason and evidence>" on ${ticket}, then resubmit this same candidate.`,
    latest ? ` The latest waivable capture is ${capture} (${signature}).` : ' No timeout or failed_suite capture of this candidate, command, and dispatch attempt is recorded yet, so there is nothing to waive.',
    ' A waiver binds one timeout or failed_suite capture of this candidate, command, and dispatch attempt; the claim holder or submitter cannot author it; integration verification still runs.',
    ' The orchestrator must pass by:"<its own identity>" on that comment call: an executor subagent shares its orchestrator\'s session, so a waiver posted without "by" is recorded as the claim holder and is refused at write time, and the "authority=" field in the body never overrides the recorded author. The comment ack reports whether the waiver binds, which capture it names, and whether that capture\'s candidate is still the live one.',
    rejected.length ? ` Ignored capture waivers: ${rejected.join('; ')}.` : '',
  ].join('');
}

// SQ-185: after context compaction an executor can lose the dispatched verify-capture wrapper
// invocation entirely. Before this, neither the refusal, the CLI help, nor the launcher printed
// it, so recovery needed orchestrator help to rebuild it from capturedVerifyCommand() in
// lib/agentsync.js. This mirrors that same command shape from inside the refusal itself, resolved
// from the running plugin's own path (never a hardcoded version directory) so it survives an
// upgrade between dispatch and resubmission, with the pinned verify command pre-encoded because
// it is always known here. The project path is only known when a caller threads it through, so a
// missing project degrades to guidance naming exactly what to append rather than a broken command.
function verifyCaptureScriptPath(): string {
  return path.join(__dirname, '..', 'verify-capture.js');
}

export function verifyCaptureWrapperCommand(command: string, ticketRef: string, project?: string): string {
  const trimmed = String(command || '').trim();
  if (!trimmed) return '';
  const encoded = Buffer.from(trimmed, 'utf8').toString('base64');
  const ref = String(ticketRef || '').trim();
  const proj = String(project || '').trim();
  const target = ref && proj ? ` --project ${JSON.stringify(proj)} --ticket ${JSON.stringify(ref)}` : '';
  return `node ${JSON.stringify(verifyCaptureScriptPath())} --base64 ${encoded}${target}`;
}

function verifyCaptureRecoveryGuidance(command: string, ticketRef: string, project?: string): string {
  const wrapper = verifyCaptureWrapperCommand(command, ticketRef, project);
  if (!wrapper) return '';
  const proj = String(project || '').trim();
  const ref = String(ticketRef || '').trim();
  const bindingNote = proj
    ? ''
    : ` Bind it to this ticket and attempt by adding --project ${JSON.stringify('<the absolute repo path this ticket is dispatched against>')} --ticket ${JSON.stringify(ref)}.`;
  return ` Recover the wrapper invocation yourself: ${wrapper}${bindingNote}`;
}

export function commandVerificationResult(requirement: VerificationRequirement, evidence: string, captures: readonly CompletedVerificationCapture[], ticket: string, candidate: VerificationCandidate, dispatchNonce: string, waiverOptions: CaptureWaiverOptions = {}, project?: string) {
  const command = requirement.command || '';
  if (evidence !== command) {
    const message = 'verification must match the declared executor verify command and the prepared command verifier; executors cannot replace the required command.';
    return Object.freeze({
      result: Object.freeze({ kind: requirement.kind, status: 'failed_check' as const, evidence: message, command, failureIdentities: Object.freeze(['verification:evidence-mismatch']) }),
      expectedEvidence: command,
      diagnostic: Object.freeze({ code: 'executor_verify_mismatch', message, retryable: true }),
    });
  }
  const carried = new Set((waiverOptions.carriedCandidates || []).map((value) => String(value || '').trim().toLowerCase()).filter(Boolean));
  const sameCandidate = (capture: CompletedVerificationCapture) => capture.candidate.source === candidate.source
    && (capture.candidate.value === candidate.value
      || (candidate.source === 'git' && carried.has(String(capture.candidate.value || '').toLowerCase())));
  const sameIdentity = (capture: CompletedVerificationCapture) => capture.ticket === ticket
    && capture.command === command
    && sameCandidate(capture)
    && capture.dispatchNonce === dispatchNonce;
  const completedCapture = captures.find((capture) => sameIdentity(capture) && capture.status === 'passed');
  if (!completedCapture) {
    const eligible = captures.filter((capture) => sameIdentity(capture) && LOAD_ONLY_CAPTURE_STATUSES.includes(capture.status));
    const excluded = new Set((waiverOptions.excludedAuthors || []).map((author) => String(author || '').trim()).filter(Boolean));
    const { markers, malformed } = captureWaiverMarkers(waiverOptions.comments);
    const rejected = [...malformed];
    for (const marker of markers.slice().reverse()) {
      const waived = eligible.find((capture) => capture.id === marker.captureId);
      if (!marker.by || excluded.has(marker.by)) {
        rejected.push(`capture ${marker.captureId} waiver by ${marker.by || '<unknown>'} (the claim holder or submitter cannot waive its own capture)`);
      } else if (!waived) {
        rejected.push(`capture ${marker.captureId} waiver by ${marker.by} (not a timeout or failed_suite capture of this candidate, command, and dispatch attempt)`);
      } else if (marker.signature !== captureFailureSignature(waived)) {
        rejected.push(`capture ${marker.captureId} waiver by ${marker.by} (signature ${marker.signature} does not match the recorded ${captureFailureSignature(waived)})`);
      } else {
        const signature = captureFailureSignature(waived);
        const waiver: VerificationWaiver = Object.freeze({
          authority: marker.authority,
          reason: marker.reason,
          affectedGate: CAPTURE_WAIVER_GATE,
          scope: `load-only capture ${waived.id} (${signature}) of ${candidate.source}:${candidate.value}, dispatch attempt ${dispatchNonce || '<none>'}, waived by ${marker.by}`,
        });
        return Object.freeze({
          result: Object.freeze({
            kind: requirement.kind,
            status: 'skipped' as const,
            evidence: command, // admission matches evidence to the pinned command; the reason lives in waiver
            command,
            logPath: waived.logPath || null,
            exitCode: waived.exitCode ?? null,
            waiver,
            diagnostics: Object.freeze([verificationWaiverDiagnostic(waiver)]),
          }),
          expectedEvidence: command,
        });
      }
    }
    // SQ-520 (from SQ-500): an executor that committed past the pinned commit captured the newer
    // commit, then submitted the pinned one and was told only to capture again. Name the passed
    // capture this attempt already holds, and that submitting its commit repins the ticket ref.
    const passedElsewhere = captures.filter((capture) => capture.ticket === ticket
      && capture.command === command
      && capture.dispatchNonce === dispatchNonce
      && capture.status === 'passed'
      && capture.candidate.source === candidate.source
      && capture.candidate.value !== candidate.value);
    const latestPassed = passedElsewhere[passedElsewhere.length - 1];
    const passedElsewhereGuidance = latestPassed
      ? ` This dispatch attempt already holds passed capture ${latestPassed.id} of ${latestPassed.candidate.source}:${latestPassed.candidate.value}. If that commit is your final candidate, submit it instead: submit repins refs/sidequest/${ticket} to it when it descends from the pinned commit or is a content-identical rebase of it.`
      : '';
    const message = `No completed passed verification capture exists for ${ticket}, dispatch attempt ${dispatchNonce || '<none>'}, ${candidate.source}:${candidate.value}, and declared command ${JSON.stringify(command)}.${passedElsewhereGuidance} Run ${JSON.stringify(command)} through the dispatched verify-capture wrapper again after finalizing that candidate, then resubmit. An earlier capture carries forward only when that capture's commit is an ancestor of the candidate and the diff between them touches nothing outside .release/unreleased/, so commit the release fragment as its own commit after a green capture rather than with other changes.${verifyCaptureRecoveryGuidance(command, ticket, project)}${captureWaiverGuidance(ticket, eligible, rejected)}`;
    return Object.freeze({
      result: Object.freeze({ kind: requirement.kind, status: 'failed_check' as const, evidence: message, command, failureIdentities: Object.freeze(['verification:capture-required']) }),
      expectedEvidence: null,
      diagnostic: Object.freeze({ code: 'verification_capture_required', message, retryable: true }),
    });
  }
  return Object.freeze({
    result: Object.freeze({
      kind: requirement.kind,
      status: 'passed' as const,
      evidence: command,
      command,
      logPath: completedCapture.logPath || null,
      exitCode: completedCapture.exitCode ?? null,
    }),
    expectedEvidence: command,
  });
}

export function captureVerificationResult(requirement: VerificationRequirement, capture: Capture): VerificationResult {
  if (capture.status === 'passed') {
    return Object.freeze({ kind: requirement.kind, status: 'passed', evidence: requirement.evidenceContract, command: capture.command || requirement.command || null, logPath: capture.logPath || null });
  }
  const status: VerificationStatus = capture.status === 'failed_suite'
    ? 'failed_suite'
    : capture.status === 'timeout'
      ? 'timeout'
      : capture.status === 'toolchain_missing'
        ? 'toolchain_missing'
        : 'could_not_run';
  const identity = capture.exitCode == null ? status : `${status}:exit-${capture.exitCode}`;
  return Object.freeze({ kind: requirement.kind, status, evidence: String(capture.reason || ''), command: capture.command || requirement.command || null, logPath: capture.logPath || null, failureIdentities: Object.freeze([identity]) });
}
