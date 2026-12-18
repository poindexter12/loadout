import { canonicalPreparedDispatchExecutor } from './prepared-dispatch.js';

export interface ClaimIdentity {
  by?: string;
  at?: string;
}

export interface ClaimContext extends ClaimIdentity {
  claim?: ClaimIdentity;
  submission?: ClaimIdentity;
  dispatchExecutor?: string;
  dispatch?: { executor?: string; tokenFile?: string };
  model?: string;
  effort?: string;
  exec?: { agent?: string };
}

type RefusalMessage = (ref: string, claim: ClaimContext, projectPath?: string) => string;

function correctedMcpClaim(ref: string, ticket: ClaimContext = {}, projectPath?: string): string {
  const executor = canonicalPreparedDispatchExecutor(ticket) || '<prepared executor>';
  const effort = ticket.effort || '<prepared effort>';
  const tokenFile = ticket.dispatch?.tokenFile || '<dispatch token file>';
  const project = projectPath || '<current board project>';
  return `Corrected MCP claim, without \`direct\`: \`mcp__plugin_sidequest_board__claim({ ref: ${JSON.stringify(ref)}, by: "<choose a unique id>", executor: ${JSON.stringify(executor)}, effort: ${JSON.stringify(effort)}, project: ${JSON.stringify(project)}, tokenFile: ${JSON.stringify(tokenFile)} })\`.`;
}

function dispatchedClaimGuidance(ref: string, ticket: ClaimContext, projectPath?: string): string {
  const expected = canonicalPreparedDispatchExecutor(ticket) || '<prepared executor>';
  if (!ticket.dispatch?.tokenFile) {
    return `Expected executor: \`${expected}\`. Run \`sidequest dispatch ${ref}\` first to get the current token file.`;
  }
  return `Expected executor: \`${expected}\`. ${correctedMcpClaim(ref, ticket, projectPath)}`;
}
function refusalOwner(context: ClaimContext): string {
  return context.by || context.claim?.by || context.submission?.by || 'another executor';
}

function notOwnerRecovery(ref: string, context: ClaimContext): string {
  if (context.submission?.by && !context.claim?.by) {
    return `${ref} has a parked submission from "${context.submission.by}". Its producer is terminal: do not ask it to release or resume. The control plane must publish it, use \`sidequest rework ${ref} --by ${context.submission.by}\` (the candidate owner, not the reviewer) when an unbound candidate needs repair, or follow the bound review's oracle and repair flow.`;
  }
  return `This is a live claim. Ask the claim holder to release it with \`sidequest release ${ref}\`. ${forcedClaimReleaseGuidance(ref, refusalOwner(context))}`;
}

// The one path an operator used to have to discover for themselves, because no
// refusal named it: passing the holder's own id. That works, and it records the
// departed executor as the actor for something the control plane did. Say so
// wherever a claim refuses, and name the sanctioned alternative (SQ-69).
export function forcedClaimReleaseGuidance(ref: string, holder?: string): string {
  const who = holder && holder !== 'another executor' ? `"${holder}"` : 'that holder';
  return `Do NOT release under ${who}'s identity to get around this: the board would record ${who} as the actor for your action, indistinguishable from a live agent handing back its own work. If you have evidence that holder is gone, reclaim it under your OWN identity and say why: \`mcp__plugin_sidequest_board__release({ ref: ${JSON.stringify(ref)}, by: "<your control-plane id>", kind: "handback", reason: "<the observed death evidence>", force: true })\` (CLI \`sidequest release ${ref} --by <your-id> --force --reason "<evidence>"\`). The reason is required and it is the whole point: the release records \`claimRelease.kind: "forced"\` with \`takenFrom\` naming the dispossessed holder, so a takeover can never read as a self-release. Forcing without a recorded reason still refuses, because an unevidenced takeover of a live claim is claim theft. If you have no such evidence, the holder may simply be working quietly: run \`sidequest claims sweep --json\` and read this claim's \`skipped\` entry, which names the threshold that actually governs it and how long it has been board-quiet.`;
}

export const CLAIM_REFUSAL_MESSAGES: Readonly<Record<string, RefusalMessage>> = Object.freeze({
  not_found: (ref) => `${ref} does not exist on this board. Run \`sidequest list\` and claim a listed ticket.`,
  done: (ref) => `${ref} is already done. Choose another ticket with \`sidequest ready\`.`,
  claimed: (ref, claim) => `${ref} is already claimed by "${claim.by}"${claim.at ? ` since ${claim.at}` : ''}. Run \`sidequest pulse ${ref}\`. Do not work it or force-take a live claim. Only after observed terminal evidence, salvage useful work and release that exact claim with \`sidequest release ${ref}\` before fresh dispatching.`,
  not_owner: (ref, claim) => `${ref} is owned by "${refusalOwner(claim)}" rather than you. ${notOwnerRecovery(ref, claim)}`,
  busy: (ref) => `${ref} is temporarily locked by another claim attempt. Retry \`sidequest claim ${ref}\` in a moment.`,
  empty: () => 'No tickets are available on this board. Run `sidequest ready` to inspect the queue.',
  submitted: (ref, ticket) => `${ref} is READY_FOR_INTEGRATION with a submitted commit. Run the orchestrator publish flow. While it is UNBOUND, a review rejection is \`sidequest rework ${ref} --by ${ticket?.submission?.by || "<candidate-owner>"} --review <evidence> --reason "what needs repair"\`, then dispatch the same ticket for a normal repair claim; the old candidate remains recorded until replacement submission. Once a \`review-audit\` ticket is bound to the candidate, rework, clear, reclaim, and amendment all refuse without writing: record the failed review's evidence on the review ticket, release that review with kind \`oracle\`, and repair through a fresh ticket, dispatch, commit, review, and candidate. \`submit --clear\` intentionally drops an unbound candidate and is only for an integration bounce. \`release\`/\`update\` alone refuse rather than silently leaving it wedged (SQ-1010).`,
  dispatch_required: (ref) => `${ref} is category-routed and has no prepared dispatch. File a spike for investigation when needed, then run \`sidequest dispatch ${ref}\` and spawn its returned executor. Inline is limited to the inline-safe allowlist: \`sidequest claim ${ref} --direct --reason "why this is inline-safe"\` (MCP \`direct:true\` with \`reason\`).`,
  token: (ref) => `${ref} has a prepared dispatch whose token file was missing, unreadable, or invalid. Re-run the exact claim from this executor's briefing with its dispatched \`tokenFile\` path; do not transcribe the token, retry dispatch from this executor, or release a dispatch you did not claim. The orchestrator should run \`sidequest pulse ${ref}\`: if it reports prepared or launched with no bound runtime identity, claim, or checkpoint, or stalled because a bound runtime never claimed past the claim-idle backstop, retire it in one call with \`sidequest dispatch ${ref} --recovery-evidence "<observed failed-claim evidence>"\` (MCP \`recoveryEvidence\`), which records the evidence on the failed attempt and prepares a fresh one; if the host reported that bound runtime's own task failed, add \`--recovery-task-id <failed task id>\` (MCP \`recoveryTaskId\`) to retire it at once without waiting out the backstop, because an agent killed before its first turn never reaches a terminal hook; otherwise wait for the active attempt to become terminal before dispatching again.`,
  prepared_compatibility_stale: (ref) => `${ref}'s prepared Sidequest runtime/version snapshot no longer matches the installed MCP and hooks configuration, so the token-file refusal already retired that dispatch attempt. Stop without claiming. The orchestrator can dispatch ${ref} again for a fresh token file.`,
  unbound_dispatch: (ref) => `${ref} could not bind this executor runtime to its isolated dispatch. Claim it with the dispatched token file and exact executor from its briefing; the token file binds the claiming runtime. If that claim still fails, comment the refusal evidence and release ${ref} with kind \`technical_blocker\` so the orchestrator can redispatch it. Do not hand a command to the user.`,
  executor_mismatch: (ref, ticket, projectPath) => `${ref} has a prepared dispatch for a different executor. A token-file-valid claim from the currently-derived executor self-heals version skew, so re-run the claim from its briefing with that token file. ${dispatchedClaimGuidance(ref, ticket, projectPath)}`,
  direct_not_allowed: (ref, ticket, projectPath) => `${ref} resolves to ${ticket.model} · ${ticket.effort}. ${dispatchedClaimGuidance(ref, ticket, projectPath)} Direct claims are only for the inline-safe allowlist: a pinpointed integration mechanical fix, release bookkeeping, or the existing user-directed 1–2 named-file edit. "context already loaded", "small change", "faster myself", handoff/transfer cost, investigation or other-file reading, new behavior/API, and a failing test that does not pinpoint the location are invalid reasons.`,
  direct_reason_required: (ref) => `${ref} needs a recorded direct rationale. Add \`--reason "why this is inline-safe"\` (at least 20 characters) to \`sidequest claim ${ref} --direct\`, or pass MCP \`reason\`.`,
  direct_conflict: (ref) => `${ref} already has a prepared dispatch. Run \`sidequest dispatch ${ref}\` and spawn its returned executor with the current token file.`,
  terminal_claim_takeover_required: (ref) => `${ref}'s terminal executor claim should already have been released. Run \`sidequest pulse ${ref}\`; if it remains held, preserve the recorded checkpoint or worktree and release that exact claim before fresh-dispatching. Do not wait for an idle timeout or force-take a live executor.`,
  candidate_review_locked: (ref) => `${ref} has a candidate bound to a review-audit ticket, so it cannot be reclaimed, amended, cleared, or rejected directly. Record the failed review's evidence on the review ticket, then \`sidequest release <review-ref> --kind oracle --oracle "<what a human must decide>"\`. If the oracle accepts that defect conclusion, the binding records the candidate rejection; repair is a fresh ticket, dispatch, claim, commit, review, and candidate, then an integrated repair can supersede the rejected submission.`,
  not_claimed: (ref) => `${ref} is not claimed by anyone. Run \`sidequest claim ${ref}\` before submitting.`,
  no_submission: (ref) => `${ref} has no submission to clear. Run \`sidequest submissions\` to inspect work awaiting integration.`,
});

export function claimRefusalMessage(reason: string, ref: string, claim: ClaimContext = {}, projectPath?: string): string {
  const message = CLAIM_REFUSAL_MESSAGES[reason];
  return message ? message(ref, claim, projectPath) : `${ref} could not be claimed because ${reason}. Run \`sidequest pulse ${ref}\` and follow its current status.`;
}

// PR delivery (board deliveryChannel mode "pr"): integrate opens one PR per
// wave and CI on that PR is the wave gate. These strings tell the caller what
// to do next for the awaiting-merge state and each PR-mode refusal. None of
// them may suggest the local-mode moves (a local full suite, the publish lock,
// or pushing HEAD:main): in pr mode main only moves when GitHub merges the PR.
export const PR_DELIVERY_GUIDANCE: Readonly<Record<string, string>> = Object.freeze({
  'awaiting-merge': 'The wave PR is open with auto-merge and CI on it is the wave gate; the tickets stay doing until it merges. Re-call integrate on the same refs, without wave, to reconcile: merged closes every participant with the PR merge commit as delivery, still pending returns awaiting-merge again. Do not run the local full suite, take the publish lock, or push HEAD:main for this wave.',
  wave_ci_failed: 'A required check failed on the wave PR; failingChecks names them and pr carries the url. Read the failing check logs on the PR. A flaky check can be re-run on GitHub and integrate re-called, which restores awaiting-merge while it is pending. A real defect goes back through rework or a superseding candidate, and the repaired wave opens a new PR under a new wave id.',
  wave_pr_closed_unmerged: 'The wave PR was closed without merging, so nothing reached the target branch and no ticket closed. To deliver the participants, assemble a new wave from them (integrate with wave, then integrate): it opens a new PR on its own branch, and the closed PR stays with the wave that opened it. Rework only a participant whose candidate caused the close; accepted candidates need no rework. Reopen the closed PR and re-call integrate only when its branch still holds what should land.',
  pr_delivery_unavailable: 'PR delivery cannot reach GitHub; cause says why (gh missing or unauthenticated, no such remote, or an unresolvable deliveryChannel). Nothing was pushed or recorded. Fix the cause and re-call integrate. To deliver locally instead, set board_config deliveryChannel mode "local" (or none) first; do not push HEAD:main by hand.',
  wave_delivery_error: 'The wave merge failed while being built in a temporary worktree, before any push: no branch reached the remote, no PR was opened, and no ticket changed. message names the git step. If it says the step timed out or was killed by a signal, the host was overloaded; it is safe to re-call integrate on the same refs, without wave, once load drops. Any other git failure needs its cause fixed before retrying.',
  wave_merge_unreachable: 'GitHub reports the PR merged but its merge commit is not yet reachable from the remote target after fetch. Nothing was recorded. Re-call integrate once the remote has caught up.',
});

export function prDeliveryGuidance(state: string): string {
  return PR_DELIVERY_GUIDANCE[state] || '';
}

export function routingDisabledMessage(ref: string): string {
  return `Routing is disabled on this board, so ${ref} cannot be dispatched. Run \`sidequest routing enabled\` then \`sidequest dispatch ${ref}\`; direct work is limited to the inline-safe allowlist: \`sidequest claim ${ref} --direct --reason "why this is inline-safe"\`.`;
}

export function negativeControlRecoveryGuidance(): string {
  return 'Revert the non-test changes, run the changed tests, and keep them importable. Only an assertion failure in the changed tests proves they catch wrong behavior; an ImportError or collection error only proves a symbol vanished. Post [sidequest:negative-control] target=<broken file:line or behavior>; assertion=<named assertion>; <command> failed=<n> with n greater than zero. The target and assertion must be the changed behavior this ticket is about. Then restore the change and run the declared verify. You may add context after failed=<n>. For every added or modified named test, add [sidequest:negative-control-test] failed <test name>; for a test named by a template literal, such as one generated in a loop, the runtime name the test runner printed is accepted. If a named test does not cover the reverted change, add [sidequest:negative-control-test] unaffected <test name> because <reason> instead. If the control cannot run, post a line beginning [sidequest:negative-control] waived <reason of at least 20 characters>; "waived: <reason>" is accepted too.';
}

export interface VerificationTimeoutFacts {
  status?: unknown;
  durationMs?: unknown;
  timeoutMilliseconds?: unknown;
}

function positiveMilliseconds(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : null;
}

function millisecondsText(value: number): string {
  return `${value}ms (${Math.round(value / 1000)}s)`;
}

/**
 * Recovery text for a verification the runner stopped at the integration cap.
 * The cap is per-board config (`integrationVerifyTimeoutMs`), so the refusal
 * names the observed run time, the effective cap, and the exact route to raise
 * it. Returns '' for any non-timeout result.
 */
export function verificationTimeoutGuidance(verify: VerificationTimeoutFacts | null | undefined, maxMs?: unknown): string {
  if (!verify || verify.status !== 'timeout') return '';
  const cap = positiveMilliseconds(verify.timeoutMilliseconds);
  const observed = positiveMilliseconds(verify.durationMs);
  const max = positiveMilliseconds(maxMs);
  const ran = observed == null ? 'Verification was stopped' : `Verification ran ${millisecondsText(observed)} and was stopped`;
  const at = cap == null ? 'at the board integration verify cap' : `at the board integration verify cap of ${millisecondsText(cap)}`;
  const limit = max == null ? '' : ` (maximum ${max})`;
  return `${ran} ${at}; the command did not fail. The cap is per-board config, not a code constant: raise it with board_config({ integrationVerifyTimeoutMs: <ms> })${limit} above the command's real run time and retry, or re-pin the ticket's pending verify to a faster command with update({ ref, verify: "<narrower command>" }) from the orchestrator. The candidate is not defective on this evidence.`;
}
